const express = require('express');
const { spawn } = require('child_process');
const archiver = require('archiver');
const fs = require('fs');
const path = require('path');

// === Пути ===
const isWin = process.platform === 'win32';
const YT_DLP = path.join(__dirname, 'bin', isWin ? 'yt-dlp.exe' : 'yt-dlp');
const FFMPEG_PATH = isWin ? path.join(__dirname, 'bin', 'ffmpeg.exe') : '/usr/bin/ffmpeg';
const TEMP_DIR = path.join(__dirname, 'temp');

// Максимум одновременно обрабатываемых ссылок.
const MAX_CONCURRENT_DOWNLOADS = 3;

// === Добавляем bin в PATH (Windows) ===
const BIN_DIR = path.join(__dirname, 'bin');
if (process.platform === 'win32' && !process.env.PATH.includes(BIN_DIR)) {
  process.env.PATH = `${BIN_DIR};${process.env.PATH}`;
}

// === Проверки ===
if (!fs.existsSync(YT_DLP)) {
  console.error('ОШИБКА: yt-dlp.exe не найден в bin/');
  process.exit(1);
}
if (!fs.existsSync(FFMPEG_PATH)) {
  console.error('ОШИБКА: ffmpeg.exe не найден в bin/');
  process.exit(1);
}
process.env.FFMPEG_LOCATION = FFMPEG_PATH;

// === Создаём temp и очищаем остатки предыдущего запуска ===
fs.mkdirSync(TEMP_DIR, { recursive: true });
try {
  for (const entry of fs.readdirSync(TEMP_DIR)) {
    fs.rmSync(path.join(TEMP_DIR, entry), { recursive: true, force: true });
  }
} catch (err) {
  console.error('Не удалось полностью очистить temp:', err.message);
}

// === Express ===
const app = express();
const PORT = 3000;
const HOST = '0.0.0.0';

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: true }));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Извлекает ссылки YouTube из обычного текста, включая строки,
// скопированные из Telegram вида: [дата] ID: https://youtube.com/watch?... .
function extractYoutubeUrls(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput : '';
  const candidates = text.match(/https?:\/\/[^\s<>\"']+/gi) || [];
  const urls = [];

  for (let candidate of candidates) {
    // Убираем пунктуацию, которая могла попасть в конец ссылки при копировании.
    candidate = candidate.replace(/[),.;!?}\]]+$/g, '');

    try {
      const parsed = new URL(candidate);
      const hostname = parsed.hostname.toLowerCase();
      const isYoutubeHost = hostname === 'youtube.com' ||
        hostname.endsWith('.youtube.com') ||
        hostname === 'youtu.be';

      if (isYoutubeHost && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
        urls.push(candidate);
      }
    } catch {
      // Пропускаем повреждённые или неполные URL.
    }
  }

  return urls;
}

app.post('/download', async (req, res) => {
  // Берём только сами URL; текст даты, ID и двоеточия из Telegram игнорируется.
  const urls = extractYoutubeUrls(req.body.url);
  console.log(`Получено корректных ссылок YouTube: ${urls.length}`);

  if (urls.length === 0) {
    return res.status(400).send('<h3>Нет корректных ссылок YouTube!</h3><a href="/">Назад</a>');
  }

  // У каждого HTTP-запроса своя папка: параллельные задания не пересекаются.
  let jobDir;
  try {
    jobDir = await fs.promises.mkdtemp(path.join(TEMP_DIR, 'job-'));
  } catch (err) {
    console.error('Не удалось создать временную папку:', err);
    return res.status(500).send('Не удалось создать временную папку.');
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="YouTube_MP3_Pack_${Date.now()}.zip"`
  );
  res.setHeader('Cache-Control', 'no-cache');

  // MP3 уже сжат, поэтому повторное ZIP-сжатие почти не уменьшает размер.
  const archive = archiver('zip', { zlib: { level: 0 } });
  const activeProcesses = new Set();
  let clientDisconnected = false;

  archive.on('warning', err => console.warn('ZIP предупреждение:', err.message));
  archive.on('error', err => {
    console.error('ZIP ошибка:', err);
    if (!res.destroyed) res.destroy(err);
  });
  archive.pipe(res);

  // Если клиент прервал скачивание, прекращаем активные yt-dlp/FFmpeg.
  res.on('close', () => {
    if (!res.writableFinished) {
      clientDisconnected = true;
      for (const child of activeProcesses) {
        try { child.kill(); } catch {}
      }
      try { archive.abort(); } catch {}
    }
  });

  try {
    const results = new Array(urls.length);
    let nextIndex = 0;

    async function worker() {
      while (!clientDisconnected) {
        // Получение индекса происходит синхронно до первого await,
        // поэтому два worker не возьмут одну и ту же ссылку.
        const index = nextIndex++;
        if (index >= urls.length) return;

        try {
          console.log(`\n[${index + 1}/${urls.length}] Начинаю обработку: ${urls[index]}`);
          results[index] = await downloadAndConvert(
            urls[index],
            index,
            jobDir,
            activeProcesses
          );
          console.log('УСПЕХ:', results[index].archiveName);
        } catch (err) {
          console.error(`ОШИБКА [${index + 1}]:`, err.message || err);
          results[index] = {
            ok: false,
            errorText:
              `URL: ${urls[index]}\n` +
              `Ошибка: ${String(err.message || err)}\n` +
              `Время: ${new Date().toISOString()}\n\n`
          };
        }
      }
    }

    const workerCount = Math.min(MAX_CONCURRENT_DOWNLOADS, urls.length);
    console.log(`Запускаю ${workerCount} рабочих потока(ов). Лимит: ${MAX_CONCURRENT_DOWNLOADS}.`);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (clientDisconnected) return;

    // Добавляем результаты в ZIP строго в исходном порядке ссылок,
    // хотя скачивание и конвертация выполнялись параллельно.
    let success = 0;
    for (let index = 0; index < results.length; index++) {
      const result = results[index];
      const indexPrefix = String(index + 1).padStart(4, '0');

      if (result && result.ok) {
        archive.file(result.filePath, { name: result.archiveName });
        success++;
      } else {
        const errorText = result?.errorText || `URL: ${urls[index]}\nОшибка: задача не была завершена.\n`;
        archive.append(Buffer.from(errorText, 'utf8'), {
          name: `_ERROR_${indexPrefix}.txt`
        });
      }
    }

    if (success === 0) {
      archive.append(Buffer.from('Ни одно видео не удалось скачать.'), {
        name: 'README.txt'
      });
    }

    // Ждём не только финализации архива, но и завершения отправки HTTP-ответа.
    const responseFinished = new Promise((resolve, reject) => {
      res.once('finish', resolve);
      res.once('close', resolve);
      archive.once('error', reject);
    });

    await Promise.all([archive.finalize(), responseFinished]);
    console.log(`\nГОТОВО! Успешно: ${success}/${urls.length}`);
  } catch (err) {
    console.error('Ошибка обработки задания:', err);
    if (!res.destroyed) res.destroy(err);
  } finally {
    // Удаляем только временную папку этого запроса.
    try {
      await fs.promises.rm(jobDir, { recursive: true, force: true });
    } catch (err) {
      console.error('Не удалось удалить временную папку:', err.message);
    }
  }
});

async function downloadAndConvert(url, index, jobDir, activeProcesses) {
  const indexPrefix = String(index + 1).padStart(4, '0');
  const outputTemplate = path.join(jobDir, `${indexPrefix}_%(title)s.%(ext)s`);
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };

  const args = [
    '-f', 'bestaudio',
    '--no-playlist',
    '--output', outputTemplate,
    '--newline',
    url
  ];

  await runProcess(YT_DLP, args, {
    env,
    activeProcesses,
    label: `YT-DLP ${indexPrefix}`
  });

  // close у yt-dlp означает, что процесс завершён и файл уже закрыт.
  const files = await fs.promises.readdir(jobDir);
  const supportedExtensions = ['.mp3', '.webm', '.m4a', '.aac', '.opus', '.ogg', '.mp4'];
  const found = files.find(file => {
    const lower = file.toLowerCase();
    return file.startsWith(`${indexPrefix}_`) &&
      supportedExtensions.some(extension => lower.endsWith(extension));
  });

  if (!found) {
    throw new Error('Файл не найден после скачивания yt-dlp');
  }

  const inputPath = path.join(jobDir, found);
  let finalPath = inputPath;

  if (!found.toLowerCase().endsWith('.mp3')) {
    const mp3Name = found.replace(/\.[^.]+$/, '.mp3');
    const mp3Path = path.join(jobDir, mp3Name);
    console.log(`[${indexPrefix}] Конвертирую в MP3: ${mp3Name}`);

    await convertToMp3(inputPath, mp3Path, activeProcesses);
    await fs.promises.unlink(inputPath).catch(() => {});
    finalPath = mp3Path;
  }

  const archiveName = path.basename(finalPath)
    .replace(/\.mp3$/i, '')
    .replace(/[<>:"/\\|?*｜]/g, '_')
    .replace(/\s+/g, ' ')
    .substring(0, 80) + '.mp3';

  return {
    ok: true,
    filePath: finalPath,
    archiveName
  };
}

function runProcess(executable, args, { env, activeProcesses, label }) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      env
    });

    activeProcesses.add(child);

    child.stdout.on('data', chunk => {
      console.log(`[${label}]`, chunk.toString('utf8').trim());
    });
    child.stderr.on('data', chunk => {
      console.log(`[${label} ERR]`, chunk.toString('utf8').trim());
    });

    child.once('error', err => {
      activeProcesses.delete(child);
      reject(err);
    });

    child.once('close', code => {
      activeProcesses.delete(child);
      if (code === 0) resolve();
      else reject(new Error(`${label}: процесс завершился с кодом ${code}`));
    });
  });
}

function convertToMp3(inputPath, outputPath, activeProcesses) {
  return runProcess(FFMPEG_PATH, [
    '-nostdin',
    '-hide_banner',
    '-i', inputPath,
    '-codec:a', 'libmp3lame',
    '-b:a', '192k',
    '-ar', '44100',
    '-ac', '2',
    '-id3v2_version', '3',
    '-y',
    outputPath
  ], {
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    activeProcesses,
    label: `FFMPEG ${path.basename(outputPath)}`
  });
}

app.listen(PORT, HOST, () => {
  console.log(`\nСервер запущен: http://localhost:${PORT}`);
  console.log(`yt-dlp: ${YT_DLP}`);
  console.log(`Временные файлы: ${TEMP_DIR}`);
  console.log(`Одновременных задач: ${MAX_CONCURRENT_DOWNLOADS}\n`);
});
