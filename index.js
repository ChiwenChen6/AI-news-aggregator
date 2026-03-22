import { spawn } from 'child_process';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import cron from 'node-cron';
import axios from 'axios';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

dotenv.config();

const CONFIG = {
    GITHUB_NOTY_PATH: join(__dirname, process.env.GITHUB_NOTY_PATH || '../0TEST/github_noty'),
    AI_NEWS_HARVESTER_PATH: join(__dirname, process.env.AI_NEWS_HARVESTER_PATH || '../ai-news-harvester'),
    AI_NEWS_SCHEDULER_PATH: join(__dirname, process.env.AI_NEWS_SCHEDULER_PATH || '../ai-news-scheduler'),
    NEWS_COUNT_PER_SOURCE: parseInt(process.env.NEWS_COUNT_PER_SOURCE) || 5,
    LLM_PROVIDER: process.env.LLM_PROVIDER || 'ollama',
    LLM_MODEL: process.env.LLM_MODEL || 'llama3.2',
    LLM_BASE_URL: process.env.LLM_BASE_URL || 'http://localhost:11434',
};

function getLatestJsonFile(dirPath, prefix) {
    if (!existsSync(dirPath)) return null;
    
    const files = readdirSync(dirPath)
        .filter(f => f.startsWith(prefix) && f.endsWith('.json'))
        .map(f => ({
            name: f,
            path: join(dirPath, f),
            mtime: statSync(join(dirPath, f)).mtime.getTime()
        }))
        .sort((a, b) => b.mtime - a.mtime);
    
    return files[0]?.path || null;
}

function getGitHubData() {
    return new Promise(async (resolve) => {
        const output = [];
        const proc = spawn('node', ['index.js'], {
            cwd: CONFIG.GITHUB_NOTY_PATH,
            shell: true
        });

        proc.stdout.on('data', (data) => {
            output.push(data.toString());
        });

        proc.stderr.on('data', (data) => {
            output.push(data.toString());
        });

        proc.on('close', () => {
            resolve(output.join(''));
        });

        setTimeout(() => {
            proc.kill();
            resolve(output.join('') || 'Timeout');
        }, 60000);
    });
}

function getHarvesterData() {
    return new Promise(async (resolve) => {
        const dataDir = join(CONFIG.AI_NEWS_HARVESTER_PATH, 'data');
        const latestFile = getLatestJsonFile(dataDir, '20'); // YYYY-MM-DD starts with 20
        
        if (latestFile) {
            try {
                const content = readFileSync(latestFile, 'utf-8');
                const data = JSON.parse(content);
                resolve(data.items || []);
            } catch (e) {
                resolve([]);
            }
        } else {
            resolve([]);
        }
    });
}

function getSchedulerData() {
    return new Promise(async (resolve) => {
        const outputDir = join(CONFIG.AI_NEWS_SCHEDULER_PATH, 'storage/output');
        
        if (!existsSync(outputDir)) {
            resolve([]);
            return;
        }

        const latestFile = getLatestJsonFile(outputDir, 'news_');
        
        if (latestFile) {
            try {
                const content = readFileSync(latestFile, 'utf-8');
                const data = JSON.parse(content);
                resolve(data.articles || data.items || []);
            } catch (e) {
                resolve([]);
            }
        } else {
            resolve([]);
        }
    });
}

async function fetchAllSources() {
    console.log(`[${new Date().toISOString()}] 開始抓取數據來源...`);

    const [githubData, harvesterData, schedulerData] = await Promise.all([
        getGitHubData(),
        getHarvesterData(),
        getSchedulerData(),
    ]);

    return {
        github: {
            name: 'GitHub Trending',
            items: parseGitHubData(githubData)
        },
        harvester: {
            name: 'AI News Harvester',
            items: harvesterData.slice(0, CONFIG.NEWS_COUNT_PER_SOURCE)
        },
        scheduler: {
            name: 'News Scheduler',
            items: schedulerData.slice(0, CONFIG.NEWS_COUNT_PER_SOURCE)
        }
    };
}

function parseGitHubData(output) {
    const items = [];
    const lines = output.split('\n');
    
    let currentItem = null;
    for (const line of lines) {
        const urlMatch = line.match(/https?:\/\/github\.com\/[^\s]+/);
        if (urlMatch && !line.includes('http') === false) {
            if (currentItem) items.push(currentItem);
            currentItem = {
                title: line.trim().substring(0, 100),
                url: urlMatch[0],
                source: 'GitHub'
            };
        }
    }
    if (currentItem) items.push(currentItem);
    
    return items.slice(0, CONFIG.NEWS_COUNT_PER_SOURCE);
}

async function callLLM(prompt) {
    try {
        const response = await axios.post(`${CONFIG.LLM_BASE_URL}/api/generate`, {
            model: CONFIG.LLM_MODEL,
            prompt: prompt,
            stream: false
        });
        return response.data.response;
    } catch (error) {
        console.error('LLM Error:', error.message);
        return null;
    }
}

async function summarizeWithLLM(sources) {
    const newsList = [];
    
    for (const [key, source] of Object.entries(sources)) {
        for (const item of source.items) {
            newsList.push({
                source: source.name,
                title: item.title || item.name || 'Untitled',
                url: item.url || item.link || item.html_url || ''
            });
        }
    }

    const prompt = `以下是今日 AI/科技新聞精選，請用繁體中文總結成一段不超過 200 字的摘要，並列出最重要的 5 則新聞標題：\n\n${newsList.map((n, i) => `${i + 1}. [${n.source}] ${n.title}`).join('\n')}`;

    console.log('正在使用 LLM 產生摘要...');
    const summary = await callLLM(prompt);
    return summary || 'LLM 摘要產生失敗';
}

async function sendLineNotification(message) {
    const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
    const userId = process.env.LINE_USER_ID;
    
    if (!token || token === 'your_line_channel_access_token_here') {
        console.log('LINE Token 未設定，跳過發送通知');
        console.log('訊息內容:\n', message);
        return;
    }

    try {
        await axios.post('https://api.line.me/v2/bot/message/push', {
            to: userId,
            messages: [{
                type: 'text',
                text: message
            }]
        }, {
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            }
        });
        console.log('LINE 通知已發送');
    } catch (error) {
        console.error('LINE 發送失敗:', error.response?.data || error.message);
    }
}

function formatNotification(sources, summary) {
    let message = '🤖 AI News 每日快訊\n\n';
    message += '=== LLM 摘要 ===\n';
    message += summary || '（無摘要）\n\n';
    message += '=== 新聞精選 ===\n';
    
    let count = 0;
    for (const [key, source] of Object.entries(sources)) {
        if (source.items.length === 0) continue;
        message += `\n【${source.name}】\n`;
        for (const item of source.items) {
            count++;
            const title = (item.title || item.name || 'Untitled').substring(0, 50);
            message += `${count}. ${title}\n`;
        }
    }
    
    return message;
}

async function runAggregator() {
    console.log(`\n========== ${new Date().toISOString()} ==========`);

    const sources = await fetchAllSources();
    console.log('資料取得完成');

    const summary = await summarizeWithLLM(sources);
    const message = formatNotification(sources, summary);
    
    await sendLineNotification(message);
    
    console.log('執行完成\n');
}

function setupCronJobs() {
    const schedules = [];
    for (let i = 1; i <= 10; i++) {
        const cronExpr = process.env[`SCHEDULE_${i}`];
        if (cronExpr && cronExpr.trim()) {
            schedules.push(cronExpr.trim());
        }
    }

    if (schedules.length === 0) {
        console.log('未設定排程，請在 .env 中設定 SCHEDULE_1 ~ SCHEDULE_10');
        return;
    }

    console.log(`已設定 ${schedules.length} 個排程:`, schedules.join(', '));

    for (const schedule of schedules) {
        cron.schedule(schedule, async () => {
            console.log(`觸發排程: ${schedule}`);
            await runAggregator();
        });
    }

    console.log('排程服務已啟動');
}

if (process.argv.includes('--run-now')) {
    runAggregator();
} else {
    setupCronJobs();
    console.log('AI News Aggregator 已啟動');
}