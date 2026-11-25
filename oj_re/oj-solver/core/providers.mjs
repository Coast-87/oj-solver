// core/providers.mjs —— 模型服务商预设（对照 SxzSolver 的 Providers.swift）
// 选一个服务商就把 baseUrl / 请求路径 / 鉴权方式 / 候选模型一起填好，
// 不需要自己拼地址。custom 留空表示完全手填。

export const AUTH_STYLES = [
  { id: 'bearer', label: 'Bearer', hint: 'Authorization: Bearer <key>' },
  { id: 'header', label: '自定义头', hint: '把 key 放进自定义请求头（默认 x-api-key）' },
  { id: 'query', label: 'URL 参数', hint: '?key=<key>' },
  { id: 'none', label: '无需鉴权', hint: '本地模型，通常不用 key' },
];

export const PROVIDERS = [
  {
    id: 'deepseek',
    name: 'DeepSeek 深度求索',
    baseUrl: 'https://api.deepseek.com/v1',
    path: '/chat/completions',
    authStyle: 'bearer',
    models: ['deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'],
    keyHint: 'sk-...',
    needsKey: true,
    supportsModelList: true,
  },
  {
    id: 'dashscope',
    name: '阿里云通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    path: '/chat/completions',
    authStyle: 'bearer',
    models: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
    keyHint: 'sk-...',
    needsKey: true,
    supportsModelList: true,
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    path: '/chat/completions',
    authStyle: 'bearer',
    models: ['glm-4-plus', 'glm-4-air', 'glm-4-flash'],
    keyHint: 'xxxxx.xxxxx',
    needsKey: true,
    supportsModelList: true,
  },
  {
    id: 'moonshot',
    name: '月之暗面 Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    path: '/chat/completions',
    authStyle: 'bearer',
    models: ['moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k'],
    keyHint: 'sk-...',
    needsKey: true,
    supportsModelList: true,
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    path: '/chat/completions',
    authStyle: 'bearer',
    models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'],
    keyHint: 'sk-...',
    needsKey: true,
    supportsModelList: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    path: '/chat/completions',
    authStyle: 'bearer',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    keyHint: 'sk-...',
    needsKey: true,
    supportsModelList: true,
  },
  {
    id: 'ollama',
    name: '本地 Ollama（免密钥）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    path: '/chat/completions',
    authStyle: 'none',
    models: ['qwen2.5:14b', 'qwen2.5:7b', 'deepseek-r1:14b', 'llama3.1:8b'],
    keyHint: '无需填写',
    needsKey: false,
    supportsModelList: true,
  },
  {
    id: 'custom',
    name: '自定义（OpenAI 兼容）',
    baseUrl: '',
    path: '/chat/completions',
    authStyle: 'bearer',
    models: [],
    keyHint: '你的 Key',
    needsKey: true,
    supportsModelList: true,
  },
];

export const DEFAULT_PROVIDER_ID = 'deepseek';

export function findProvider(id) {
  return PROVIDERS.find((p) => p.id === id) || null;
}

// 老配置迁移：按 baseUrl 反推是哪个服务商
export function guessProvider(baseUrl = '') {
  const u = String(baseUrl || '');
  if (!u) return null;
  return PROVIDERS.find((p) => p.baseUrl && (u === p.baseUrl || u.startsWith(p.baseUrl))) || null;
}

// 只给前端用的精简结构（不含任何密钥）
export function publicProviders() {
  return PROVIDERS.map((p) => ({
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    path: p.path,
    authStyle: p.authStyle,
    models: p.models,
    keyHint: p.keyHint,
    needsKey: p.needsKey,
    supportsModelList: p.supportsModelList,
  }));
}
