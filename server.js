const express = require('express')
const cors = require('cors')
const { spawn } = require('child_process')
const path = require('path')
const fs = require('fs')
const https = require('https')
const http = require('http')
const puppeteer = require('puppeteer-core')

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const FFMPEG_PATH = 'C:\\Users\\admin\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-8.1.1-full_build\\bin\\ffmpeg.exe'

const app = express()
const PORT = 3001
const YTDLP = path.join(__dirname, 'yt-dlp.exe')
const DOWNLOAD_DIR = path.join(__dirname, 'downloads')

if (!fs.existsSync(DOWNLOAD_DIR)) fs.mkdirSync(DOWNLOAD_DIR)

// token -> filename 映射，用于解析后预览和下载
const parsedVideos = {}

// 从分享文本中提取URL
function extractUrl(input) {
  const trimmed = input.trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  const match = trimmed.match(/https?:\/\/[^\s]+/)
  return match ? match[0] : trimmed
}

// 判断是否是抖音链接
function isDouyin(url) {
  return /douyin\.com|iesdouyin\.com/i.test(url)
}

// 抖音专用下载（Puppeteer 拦截 API 响应）
async function douyinDownload(shortUrl, filepath) {
  console.log('[抖音] 启动浏览器...')
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  })
  try {
    const page = await browser.newPage()
    await page.setRequestInterception(true)
    page.on('request', req => req.continue())

    let videoUrl = null
    let pageUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36'

    page.on('response', async resp => {
      if (videoUrl) return
      try {
        const url = resp.url()
        if (url.includes('aweme/detail') || url.includes('aweme/v1/web')) {
          const json = await resp.json()
          const video = json?.aweme_detail?.video
          const urlList = video?.play_addr_h264?.url_list || video?.play_addr?.url_list
          if (urlList?.length > 0) {
            videoUrl = urlList[0]
            console.log('[抖音] 拿到视频URL')
          }
        }
      } catch {}
    })

    console.log('[抖音] 访问视频页面...')
    await page.goto(shortUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
    // 等待 API 响应，最多 15 秒
    for (let i = 0; i < 30 && !videoUrl; i++) {
      await new Promise(r => setTimeout(r, 500))
    }
    if (!videoUrl) throw new Error('未捕获到视频地址，请确认链接有效')

    pageUA = await page.evaluate(() => navigator.userAgent)
    const cookieStr = (await page.cookies()).map(c => `${c.name}=${c.value}`).join('; ')

    console.log('[抖音] 开始下载...')
    await downloadFile(videoUrl, filepath, {
      'User-Agent': pageUA,
      'Cookie': cookieStr,
      'Referer': 'https://www.douyin.com/',
    })
  } finally {
    await browser.close()
  }
}

// 下载文件到本地
function downloadFile(url, filepath, headers = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http
    const file = fs.createWriteStream(filepath)
    const req = mod.get(url, { headers }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close()
        fs.unlinkSync(filepath)
        return downloadFile(res.headers.location, filepath, headers).then(resolve).catch(reject)
      }
      res.pipe(file)
      file.on('finish', () => file.close(resolve))
    })
    req.on('error', err => { file.close(); try { fs.unlinkSync(filepath) } catch {}; reject(err) })
    req.setTimeout(60000, () => { req.destroy(); reject(new Error('下载超时')) })
  })
}

app.use(cors({ origin: '*' }))
app.use(express.json())

app.get('/api/health', (req, res) => res.json({ ok: true }))

// 解析接口：下载到服务器，返回 token 供预览和下载
app.post('/api/parse', async (req, res) => {
  const rawUrl = req.body.url
  if (!rawUrl) return res.status(400).json({ error: '缺少 url 参数' })

  const url = extractUrl(rawUrl)
  console.log(`[解析] ${url}`)

  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  const filename = `video_${token}.mp4`
  const filepath = path.join(DOWNLOAD_DIR, filename)

  try {
    if (isDouyin(url)) {
      await douyinDownload(url, filepath)
    } else {
      await ytdlpDownload(url, filepath)
    }
    if (!fs.existsSync(filepath)) throw new Error('文件生成失败')
    parsedVideos[token] = filename
    // 5分钟后自动清理 token
    setTimeout(() => { delete parsedVideos[token] }, 300000)
    res.json({ token })
  } catch (e) {
    console.error('[解析失败]', e.message)
    try { fs.unlinkSync(filepath) } catch {}
    res.status(500).json({ error: e.message || '解析失败' })
  }
})

// 流式播放接口（支持 Range 请求，供 <video> 标签使用）
app.get('/api/stream/:token', (req, res) => {
  const filename = parsedVideos[req.params.token]
  if (!filename) return res.status(404).json({ error: '链接已过期，请重新解析' })
  const filepath = path.join(DOWNLOAD_DIR, filename)
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: '文件不存在' })

  const stat = fs.statSync(filepath)
  const range = req.headers.range

  if (range) {
    const [startStr, endStr] = range.replace(/bytes=/, '').split('-')
    const start = parseInt(startStr, 10)
    if (isNaN(start) || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end()
      return
    }
    const end = Math.min(endStr ? parseInt(endStr, 10) : start + 1024 * 1024, stat.size - 1)
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': 'video/mp4',
    })
    fs.createReadStream(filepath, { start, end }).pipe(res)
  } else {
    res.writeHead(200, {
      'Content-Length': stat.size,
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
    })
    fs.createReadStream(filepath).pipe(res)
  }
})

// 下载接口：根据 token 发送文件给浏览器
app.get('/api/download-file/:token', (req, res) => {
  const filename = parsedVideos[req.params.token]
  if (!filename) return res.status(404).json({ error: '链接已过期，请重新解析' })
  const filepath = path.join(DOWNLOAD_DIR, filename)
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: '文件不存在' })

  res.download(filepath, filename, err => {
    if (err) console.error('[发送文件失败]', err)
  })
})


// yt-dlp 下载（非抖音平台）
function ytdlpDownload(url, filepath) {
  return new Promise((resolve, reject) => {
    const args = [
      '--no-playlist',
      '--ffmpeg-location', FFMPEG_PATH,
      '--cookies-from-browser', 'chrome',
      '-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
      '--merge-output-format', 'mp4',
      '-o', filepath,
      url,
    ]
    const proc = spawn(YTDLP, args)
    let errOutput = ''
    proc.stderr.on('data', d => { errOutput += d.toString(); console.log('[yt-dlp]', d.toString().trim()) })
    proc.on('close', code => {
      if (code !== 0) reject(new Error('下载失败: ' + errOutput.slice(-300)))
      else resolve()
    })
    proc.on('error', err => reject(new Error('yt-dlp 启动失败: ' + err.message)))
  })
}

// 清理超过 1 小时的下载文件
setInterval(() => {
  try {
    const now = Date.now()
    fs.readdirSync(DOWNLOAD_DIR).forEach(f => {
      const fp = path.join(DOWNLOAD_DIR, f)
      try { if (now - fs.statSync(fp).mtimeMs > 3600000) fs.unlinkSync(fp) } catch {}
    })
  } catch {}
}, 600000)

app.listen(PORT, () => {
  console.log(`✅ 后端已启动: http://localhost:${PORT}`)
  console.log(`📂 下载目录: ${DOWNLOAD_DIR}`)
})
