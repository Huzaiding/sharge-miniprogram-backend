// 爆款视频拆解 — 微信小程序后端 (独立部署版)
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');

// ---- AI 配置 ----
const ZHIPU_KEY = process.env.ZHIPU_KEY || '57e4f0c12529437bb99101901fa306fe.aVuL7mQPOT0wizKj';
const ASR_MODEL = 'glm-asr-2512';

// ---- ffmpeg ----
function findFfmpeg() {
  try { return require('@ffmpeg-installer/ffmpeg').path; }
  catch(e) {}
  for (const p of ['ffmpeg', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try { execSync(p + ' -version', { timeout: 5000, stdio: 'pipe' }); return p; }
    catch(e) {}
  }
  return null;
}
const FFMPEG = findFfmpeg();

// ---- 工具函数 ----
function jsonParse(buf) { try { return JSON.parse(buf.toString()); } catch(e) { return null; } }

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function fetchUrl(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const { method = 'GET', headers = {}, timeout = 30000, maxRedirects = 5 } = opts;
    const urlObj = new URL(url);
    const transport = urlObj.protocol === 'https:' ? https : http;
    const req = transport.request({
      hostname: urlObj.hostname, port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
      path: urlObj.pathname + urlObj.search, method, timeout,
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15', 'Accept-Language': 'zh-CN,zh', ...headers }
    }, (res) => {
      if ([301,302,303,307,308].includes(res.statusCode) && maxRedirects > 0 && res.headers.location) {
        res.resume();
        const loc = res.headers.location.startsWith('http') ? res.headers.location : urlObj.protocol + '//' + urlObj.hostname + (res.headers.location.startsWith('/')?'':'/') + res.headers.location;
        return resolve(fetchUrl(loc, { ...opts, maxRedirects: maxRedirects - 1 }));
      }
      resolve({ res, finalUrl: url });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

function readResBody(response) {
  return new Promise((resolve, reject) => {
    const r = response.res || response;
    const chunks = [];
    r.on('data', c => chunks.push(c));
    r.on('end', () => resolve(Buffer.concat(chunks)));
    r.on('error', reject);
  });
}

function downloadFile(url, dest, opts = {}, _depth = 0) {
  return new Promise((resolve, reject) => {
    if (_depth > 10) return reject(new Error('too many redirects'));
    const urlObj = new URL(url);
    const transport = urlObj.protocol === 'https:' ? https : http;
    transport.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone)', 'Referer': 'https://www.iesdouyin.com/', ...(opts.headers||{}) },
      timeout: 60000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(downloadFile(res.headers.location, dest, opts, _depth + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const ws = fs.createWriteStream(dest);
      let size = 0;
      res.on('data', c => { size += c.length; });
      res.pipe(ws);
      ws.on('finish', () => resolve(size));
      ws.on('error', e => { try { fs.unlinkSync(dest); } catch(_){} reject(e); });
    }).on('error', reject).on('timeout', function() { this.destroy(); reject(new Error('timeout')); });
  });
}

function extractAudio(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(FFMPEG, [
      '-i', inputPath, '-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', '-y', outputPath
    ], { timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    ffmpeg.stderr.on('data', d => { stderr += d.toString(); });
    ffmpeg.on('error', reject);
    ffmpeg.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error('ffmpeg exit ' + code + ': ' + stderr.substring(0, 200)));
    });
  });
}

function callZhipuASR(audioBuffer) {
  return new Promise((resolve, reject) => {
    const boundary = '----FormBoundary' + Math.random().toString(36).substring(2);
    const CRLF = '\r\n';
    const header = Buffer.from(
      '--' + boundary + CRLF + 'Content-Disposition: form-data; name="model"' + CRLF + CRLF + ASR_MODEL + CRLF +
      '--' + boundary + CRLF + 'Content-Disposition: form-data; name="file"; filename="audio.wav"' + CRLF + 'Content-Type: audio/wav' + CRLF + CRLF
    );
    const footer = Buffer.from(CRLF + '--' + boundary + '--' + CRLF);
    const body = Buffer.concat([header, audioBuffer, footer]);
    const urlObj = new URL('https://open.bigmodel.cn/api/paas/v4/audio/transcriptions');
    const req = https.request({
      hostname: urlObj.hostname, port: 443, path: urlObj.pathname, method: 'POST',
      headers: { 'Authorization': 'Bearer ' + ZHIPU_KEY, 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length },
      timeout: 60000
    }, (res) => {
      readResBody(res).then(buf => {
        try {
          const json = JSON.parse(buf.toString());
          if (res.statusCode === 200 && json.text) resolve(json);
          else {
            const errMsg = json.error
              ? (typeof json.error === 'object' ? JSON.stringify(json.error) : String(json.error))
              : buf.toString().substring(0, 200);
            console.error('[ASR error]', res.statusCode, errMsg);
            reject(new Error('ASR: ' + errMsg));
          }
        } catch(e) { reject(new Error('ASR parse: ' + buf.toString().substring(0,200))); }
      }).catch(reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('ASR timeout')); });
    req.write(body); req.end();
  });
}

// ---- 音频分段 ASR（智谱 ASR 单文件限制 0-30 秒） ----
function splitAudioIntoChunks(inputPath, outputDir, segmentSeconds = 30) {
  return new Promise((resolve, reject) => {
    const outPattern = path.join(outputDir, 'chunk_%03d.wav');
    const ffmpeg = spawn(FFMPEG, [
      '-i', inputPath,
      '-f', 'segment',
      '-segment_time', String(segmentSeconds),
      '-segment_format', 'wav',
      '-acodec', 'pcm_s16le',
      '-ar', '16000',
      '-ac', '1',
      '-reset_timestamps', '1',
      '-y',
      outPattern
    ]);
    let stderr = '';
    ffmpeg.stderr.on('data', d => { stderr += d.toString(); });
    ffmpeg.on('close', (code) => {
      if (code !== 0) return reject(new Error('音频分段失败: ' + stderr.substring(0, 200)));
      const files = fs.readdirSync(outputDir)
        .filter(f => f.startsWith('chunk_') && f.endsWith('.wav'))
        .sort()
        .map(f => path.join(outputDir, f));
      resolve(files);
    });
  });
}

async function transcribeAudioFile(audioPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-chunks-'));
  try {
    const chunks = await splitAudioIntoChunks(audioPath, tmpDir, 30);
    if (!chunks.length) throw new Error('音频分段为空');
    const texts = [];
    for (let i = 0; i < chunks.length; i++) {
      const buf = fs.readFileSync(chunks[i]);
      const res = await callZhipuASR(buf);
      if (res.text) texts.push(res.text);
      // 避免触发频率限制，段与段之间稍作停顿
      if (i < chunks.length - 1) await new Promise(r => setTimeout(r, 120));
    }
    return texts.join('').trim();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch(_) {}
  }
}

async function extractDouyinVideoInfo(shareUrl) {
  let currentUrl = shareUrl;
  if (currentUrl.includes('v.douyin.com')) {
    try { const { finalUrl } = await fetchUrl(currentUrl, { maxRedirects: 5, timeout: 10000 }); currentUrl = finalUrl; } catch(e) {}
  }
  let videoId = null;
  const idMatch = currentUrl.match(/video\/(\d+)/);
  if (idMatch) videoId = idMatch[1];
  if (!videoId) throw new Error('无法提取视频ID');

  let title = '', videoUrl = null;
  try {
    const pageUrl = 'https://www.iesdouyin.com/share/video/' + videoId + '/';
    const { res } = await fetchUrl(pageUrl, { timeout: 15000 });
    const html = (await readResBody(res)).toString('utf-8');
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/);
    if (titleMatch) { title = titleMatch[1].replace(/&#x([0-9A-F]+);/gi, (_,h) => String.fromCharCode(parseInt(h,16))).replace(/&#(\d+);/g, (_,d) => String.fromCharCode(parseInt(d))).replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#x27;/g,"'").replace(/\s+/g,' ').replace(/\s*[-–—|]\s*抖音\s*$/,'').trim(); }
    const vidMatch = html.match(/v0[2-9]\d{2}[a-z0-9]{20,}/);
    if (vidMatch) videoUrl = 'https://aweme.snssdk.com/aweme/v1/playwm/?video_id=' + vidMatch[0] + '&ratio=720p&line=0';
  } catch(e) {}
  if (!videoUrl) videoUrl = 'https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v' + videoId.replace(/\D/g,'') + '&ratio=720p&line=0';
  return { videoId, title, videoUrl };
}

function callZhipuChat(messages, model) {
  return new Promise((resolve, reject) => {
    if (!ZHIPU_KEY) return reject(new Error('ZHIPU_KEY 未配置'));
    const body = JSON.stringify({ model: model || 'glm-4-flash', messages, temperature: 0.7, max_tokens: 4096 });
    const urlObj = new URL('https://open.bigmodel.cn/api/paas/v4/chat/completions');
    const req = https.request({
      hostname: urlObj.hostname, port: 443, path: urlObj.pathname, method: 'POST',
      headers: { 'Authorization': 'Bearer ' + ZHIPU_KEY, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 120000
    }, (res) => {
      readResBody(res).then(buf => {
        try {
          const json = JSON.parse(buf.toString());
          if (res.statusCode === 200 && json.choices?.[0]?.message?.content) {
            resolve(json.choices[0].message.content);
          } else {
            reject(new Error(json.error?.message || 'AI调用失败'));
          }
        } catch(e) { reject(new Error('Chat parse: ' + buf.toString().substring(0,100))); }
      }).catch(reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Chat timeout')); });
    req.write(body); req.end();
  });
}

// ---- HTTP 服务器 ----
const PORT = process.env.PORT || 8000;
const server = http.createServer(async (req, res) => {
  // CORS
  if (req.method === 'OPTIONS') {
    res.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  // GET /api/health
  if (req.method === 'GET' && req.url === '/api/health') {
    return sendJSON(res, 200, { ok: true, ffmpeg: !!FFMPEG, asr: ASR_MODEL, keySet: !!ZHIPU_KEY, ts: Date.now() });
  }

  // POST /api/douyin-transcribe
  if (req.method === 'POST' && req.url === '/api/douyin-transcribe') {
    const body = await readBody(req);
    const data = jsonParse(body);
    if (!data || !data.url) return sendJSON(res, 400, { error: '缺少url参数' });
    if (!/douyin\.com|iesdouyin\.com/i.test(data.url)) return sendJSON(res, 400, { error: '非抖音链接' });
    if (!FFMPEG) return sendJSON(res, 500, { error: '服务器缺少ffmpeg' });

    const tmpDir = os.tmpdir();
    const vPath = path.join(tmpDir, 'dy_v_' + Date.now() + '.mp4');
    const aPath = path.join(tmpDir, 'dy_a_' + Date.now() + '.wav');

    try {
      const { videoId, title, videoUrl } = await extractDouyinVideoInfo(data.url);
      if (!videoUrl) throw new Error('未找到视频下载地址');
      const dlSize = await downloadFile(videoUrl, vPath, { headers: { 'Referer': 'https://www.iesdouyin.com/share/video/' + videoId + '/' } });
      if (dlSize < 10000) throw new Error('视频下载失败(文件过小)');
      await extractAudio(vPath, aPath);
      const text = await transcribeAudioFile(aPath);

      try { fs.unlinkSync(vPath); } catch(_) {}
      try { fs.unlinkSync(aPath); } catch(_) {}

      sendJSON(res, 200, { success: true, text, title, videoId, textLength: text.length });
    } catch(e) {
      try { fs.unlinkSync(vPath); } catch(_) {}
      try { fs.unlinkSync(aPath); } catch(_) {}
      sendJSON(res, 500, { error: e.message });
    }
    return;
  }

  // POST /api/upload-transcribe
  if (req.method === 'POST' && req.url === '/api/upload-transcribe') {
    if (!FFMPEG) return sendJSON(res, 500, { error: '服务器缺少ffmpeg' });

    const tmpDir = os.tmpdir();
    const vPath = path.join(tmpDir, 'up_v_' + Date.now() + '.mp4');
    const aPath = path.join(tmpDir, 'up_a_' + Date.now() + '.wav');

    try {
      const videoBuf = await readBody(req);
      if (videoBuf.length < 1000) throw new Error('上传的视频文件过小');
      fs.writeFileSync(vPath, videoBuf);
      await extractAudio(vPath, aPath);
      const text = await transcribeAudioFile(aPath);

      try { fs.unlinkSync(vPath); } catch(_) {}
      try { fs.unlinkSync(aPath); } catch(_) {}

      sendJSON(res, 200, { success: true, text, textLength: text.length });
    } catch(e) {
      try { fs.unlinkSync(vPath); } catch(_) {}
      try { fs.unlinkSync(aPath); } catch(_) {}
      sendJSON(res, 500, { error: e.message });
    }
    return;
  }

  // POST /api/zhipu-chat — AI 对话代理（前端不直连智谱）
  if (req.method === 'POST' && req.url === '/api/zhipu-chat') {
    const body = await readBody(req);
    const data = jsonParse(body);
    if (!data || !data.messages || !Array.isArray(data.messages)) return sendJSON(res, 400, { error: '缺少messages参数' });
    try {
      const content = await callZhipuChat(data.messages, data.model);
      sendJSON(res, 200, { success: true, content });
    } catch(e) {
      sendJSON(res, 500, { error: e.message });
    }
    return;
  }

  // 404
  sendJSON(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log('[start] port=' + PORT + ' ffmpeg=' + (!!FFMPEG) + ' keySet=' + (!!ZHIPU_KEY) + ' node=' + process.version);
});
