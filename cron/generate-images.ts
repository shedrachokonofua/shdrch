import { mkdir } from 'node:fs/promises';
import sharp from 'sharp';

type Workflow = Record<string, any>;

type GeneratedImage = {
  index: number;
  filename: string;
  prompt: string;
  filepath: string;
  llm_model: string;
  image_model: string;
  region: string;
  era: string;
};

type ManifestEntry = Omit<GeneratedImage, 'index' | 'filepath'>;

type ComfyImage = {
  filename: string;
  subfolder?: string;
  type?: string;
};

const IMAGE_COUNT = 20;
const COMFYUI_POLL_ATTEMPTS = 120;
const COMFYUI_POLL_INTERVAL_MS = 1000;
const WEBP_OPTIONS = { quality: 82, effort: 4 };

const llmModels = [
  'aether/qwen3.8-flash-next',
];

const imageModels = [
  'z_image_turbo_bf16.safetensors',
];

const regions = [
  'West Africa (Mali, Ghana, Benin)',
  'East Africa (Ethiopia, Swahili Coast)',
  'North Africa (Egypt, Morocco, Tunisia)',
  'Central Asia (Silk Road, Mongolia, Persia)',
  'South Asia (India, Sri Lanka)',
  'Southeast Asia (Khmer, Majapahit, Siam)',
  'East Asia (China, Japan, Korea)',
  'Pacific Islands (Polynesia, Melanesia)',
  'Middle East (Mesopotamia, Levant, Arabia)',
  'Mediterranean (Greece, Rome, Byzantium)',
  'Western Europe (France, England, Spain)',
  'Northern Europe (Scandinavia, Baltic)',
  'Eastern Europe (Russia, Poland, Balkans)',
  'Mesoamerica (Maya, Aztec)',
  'South America (Inca, pre-Columbian)',
  'North America (Indigenous nations, Colonial)',
  'Australia (Aboriginal, Colonial)',
  'Caribbean (Indigenous, Colonial)',
];

const eras = [
  'ancient times (3000 BCE - 500 CE)',
  'early medieval period (500-1000 CE)',
  'high medieval period (1000-1300 CE)',
  'late medieval period (1300-1500 CE)',
  '16th century Renaissance',
  '17th century Baroque era',
  '18th century Enlightenment',
  'early 19th century',
  'mid 19th century Industrial Revolution',
  'late 19th century',
  'early 1900s (1900-1920)',
  '1920s-1930s',
];

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

function sha256Hex(data: Uint8Array): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(data);
  return hasher.digest('hex');
}

function buildImagePromptInstruction(era: string, region: string): string {
  return `Write exactly 3 sentences for an image prompt describing a realistic color historical photograph from ${era} in ${region}.

Describe it like a museum photo caption: plain language, natural color, believable daylight or lamplight, no AI art buzzwords (no "8k", "cinematic", "masterpiece", etc).

Include:
- The specific scene or moment
- Exact location details
- Time of day and lighting
- If people are present: their appearance and what they're doing
- One concrete visual detail that showcases what is distinctive about that era and place

CRITICAL: All clothing, tools, architecture, and technology must be historically accurate for ${era}. No anachronisms - only materials, techniques, and objects that existed in that specific time and place.
CRITICAL: Do not mention black-and-white, monochrome, grayscale, sepia, archival tinting, hand-coloring, faded film, or any lack of color.

Output ONLY the 3-sentence image prompt, nothing else.`;
}

async function ensureDir(dir: string) {
  await mkdir(dir, { recursive: true });
}

async function requestImagePrompt(config: {
  litellmHost: string;
  apiKey: string;
  llmModel: string;
  era: string;
  region: string;
}) {
  const res = await fetch(`${config.litellmHost}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: config.llmModel,
      messages: [{ role: 'user', content: buildImagePromptInstruction(config.era, config.region) }],
    }),
  });

  if (!res.ok) throw new Error(`LLM request failed: ${res.status} ${await res.text()}`);

  const body = await res.json() as any;
  const prompt = body.choices?.[0]?.message?.content?.trim();
  if (!prompt) throw new Error('LLM response did not include a prompt');
  return prompt;
}

function buildComfyuiHeaders(
  comfyuiToken: string | null,
  extra: Record<string, string> = {},
): Record<string, string> {
  return comfyuiToken
    ? { ...extra, Authorization: `Bearer ${comfyuiToken}` }
    : { ...extra };
}

function assertNotAuthRedirectOrDeny(label: string, res: Response) {
  if ((res.status >= 300 && res.status < 400) || res.status === 401 || res.status === 403) {
    throw new Error(`ComfyUI ${label} rejected (HTTP ${res.status}); check COMFYUI_TOKEN and gateway allowlist`);
  }
}

async function queueComfyWorkflow(config: {
  comfyuiHost: string;
  comfyuiToken: string | null;
  workflow: Workflow;
  imagePrompt: string;
  imageModel: string;
}) {
  const currentWorkflow = structuredClone(config.workflow);
  currentWorkflow['6'].inputs.text = config.imagePrompt;
  currentWorkflow['16'].inputs.unet_name = config.imageModel;

  const res = await fetch(`${config.comfyuiHost}/prompt`, {
    method: 'POST',
    redirect: 'manual',
    headers: buildComfyuiHeaders(config.comfyuiToken, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prompt: currentWorkflow }),
  });

  assertNotAuthRedirectOrDeny('prompt', res);
  if (!res.ok) throw new Error(`ComfyUI prompt failed: ${res.status} ${await res.text()}`);

  const body = await res.json() as { prompt_id: string };
  if (!body.prompt_id) throw new Error('ComfyUI response did not include a prompt_id');
  return body.prompt_id;
}

function findFirstOutputImage(outputs: Record<string, any> | undefined): ComfyImage | null {
  if (!outputs) return null;

  for (const output of Object.values(outputs)) {
    const image = output?.images?.[0];
    if (image) return image;
  }

  return null;
}

async function waitForComfyImage(
  comfyuiHost: string,
  comfyuiToken: string | null,
  promptId: string,
): Promise<ComfyImage | null> {
  for (let attempts = 0; attempts < COMFYUI_POLL_ATTEMPTS; attempts++) {
    await Bun.sleep(COMFYUI_POLL_INTERVAL_MS);

    const res = await fetch(`${comfyuiHost}/history/${promptId}`, {
      redirect: 'manual',
      headers: buildComfyuiHeaders(comfyuiToken),
    });
    assertNotAuthRedirectOrDeny('history', res);
    if (!res.ok) continue;

    const history = await res.json() as Record<string, any>;
    const outputImage = findFirstOutputImage(history[promptId]?.outputs);
    if (outputImage) return outputImage;
  }

  return null;
}

async function fetchComfyImageAsWebp(
  comfyuiHost: string,
  comfyuiToken: string | null,
  image: ComfyImage,
): Promise<Buffer> {
  const viewUrl = new URL('/view', comfyuiHost);
  viewUrl.searchParams.set('filename', image.filename);
  viewUrl.searchParams.set('subfolder', image.subfolder || '');
  viewUrl.searchParams.set('type', image.type || 'output');

  const res = await fetch(viewUrl.toString(), {
    redirect: 'manual',
    headers: buildComfyuiHeaders(comfyuiToken),
  });
  assertNotAuthRedirectOrDeny('view', res);
  if (!res.ok) throw new Error(`Image fetch failed: ${res.status}`);

  return sharp(await res.arrayBuffer())
    .webp(WEBP_OPTIONS)
    .toBuffer();
}

async function generateImage(config: {
  index: number;
  workflow: Workflow;
  outputDir: string;
  litellmHost: string;
  comfyuiHost: string;
  comfyuiToken: string | null;
  apiKey: string;
}): Promise<GeneratedImage | null> {
  const llmModel = pick(llmModels);
  const imageModel = pick(imageModels);
  const region = pick(regions);
  const era = pick(eras);

  console.log(`Generating image ${config.index}/${IMAGE_COUNT}...`);
  console.log(`  LLM: ${llmModel} | Image: ${imageModel}`);
  console.log(`  Setting: ${era} in ${region}`);

  const imagePrompt = await requestImagePrompt({
    litellmHost: config.litellmHost,
    apiKey: config.apiKey,
    llmModel,
    era,
    region,
  });
  console.log(`  Prompt: ${imagePrompt.slice(0, 80)}...`);

  const promptId = await queueComfyWorkflow({
    comfyuiHost: config.comfyuiHost,
    comfyuiToken: config.comfyuiToken,
    workflow: config.workflow,
    imagePrompt,
    imageModel,
  });

  const outputImage = await waitForComfyImage(config.comfyuiHost, config.comfyuiToken, promptId);
  if (!outputImage) {
    console.error(`  ERROR: Timeout waiting for image ${config.index}`);
    return null;
  }

  const imageData = await fetchComfyImageAsWebp(config.comfyuiHost, config.comfyuiToken, outputImage);
  const hash = sha256Hex(imageData).slice(0, 12);
  const filename = `image-${hash}.webp`;
  const filepath = `${config.outputDir}/${filename}`;

  await Bun.write(filepath, imageData);
  console.log(`  Saved: ${filename}`);

  return {
    index: config.index,
    filename,
    prompt: imagePrompt,
    filepath,
    llm_model: llmModel,
    image_model: imageModel,
    region,
    era,
  };
}

function toManifest(results: GeneratedImage[]): ManifestEntry[] {
  return results.map(({ filename, prompt, region, era, llm_model, image_model }) => ({
    filename,
    prompt,
    region,
    era,
    llm_model,
    image_model,
  }));
}

async function openbaoLogin(baoAddr: string, jwt: string): Promise<string> {
  const role = process.env.OPENBAO_ROLE || 'shdrch-ci';
  const loginRes = await fetch(`${baoAddr}/v1/auth/jwt-gitlab/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role, jwt }),
  });
  if (!loginRes.ok) {
    throw new Error(`OpenBao JWT login failed: HTTP ${loginRes.status}`);
  }
  const loginBody = await loginRes.json() as { auth?: { client_token?: string } };
  const token = loginBody.auth?.client_token;
  if (!token) throw new Error('OpenBao JWT login returned no client_token');
  return token;
}

async function readOpenbaoSecret(
  baoAddr: string,
  vaultToken: string,
  path: string,
  field: string,
): Promise<string> {
  const secretRes = await fetch(`${baoAddr}/v1/kv/data/${path}`, {
    headers: { 'X-Vault-Token': vaultToken },
  });
  if (!secretRes.ok) {
    throw new Error(`OpenBao KV read failed (${path}): HTTP ${secretRes.status}`);
  }
  const secretBody = await secretRes.json() as { data?: { data?: Record<string, string | undefined> } };
  const value = secretBody.data?.data?.[field];
  if (!value) throw new Error(`OpenBao secret kv/${path} missing ${field}`);
  return value;
}

async function resolveCredentials(): Promise<{ apiKey: string; comfyuiToken: string | null }> {
  let apiKey = process.env.LITELLM_API_KEY || '';
  let comfyuiToken: string | null = process.env.COMFYUI_TOKEN || null;

  const jwt = process.env.OPENBAO_JWT;
  const needOpenbao = !apiKey || (!comfyuiToken && Boolean(jwt));

  if (needOpenbao) {
    if (!jwt) {
      throw new Error('Missing LITELLM_API_KEY (or OPENBAO_JWT for keyless OpenBao OIDC)');
    }
    const baoAddr = trimTrailingSlashes(process.env.OPENBAO_ADDR || 'https://bao.home.shdr.ch');
    const vaultToken = await openbaoLogin(baoAddr, jwt);
    if (!apiKey) {
      apiKey = await readOpenbaoSecret(baoAddr, vaultToken, 'shdrch/litellm', 'api_key');
    }
    if (!comfyuiToken) {
      comfyuiToken = await readOpenbaoSecret(baoAddr, vaultToken, 'shdrch/comfyui', 'token');
    }
  }

  return { apiKey, comfyuiToken };
}

async function main() {
  const { apiKey, comfyuiToken } = await resolveCredentials();
  const litellmHost = trimTrailingSlashes(process.env.LITELLM_HOST || 'https://litellm.home.shdr.ch');
  const comfyuiHost = trimTrailingSlashes(process.env.COMFYUI_HOST || 'https://comfyui.home.shdr.ch');
  const outputDir = process.env.IMAGE_OUTPUT_DIR || './public/images';

  await ensureDir(outputDir);

  const workflowPath = `${import.meta.dir}/../comfyui-workflow.json`;
  const workflow = await Bun.file(workflowPath).json() as Workflow;
  const results: GeneratedImage[] = [];

  for (let index = 1; index <= IMAGE_COUNT; index++) {
    const result = await generateImage({
      index,
      workflow,
      outputDir,
      litellmHost,
      comfyuiHost,
      comfyuiToken,
      apiKey,
    });
    if (result) results.push(result);
  }

  if (results.length === 0) {
    throw new Error('Failed to generate any images; aborting before manifest write');
  }

  const metadataFile = `${outputDir}/manifest.json`;
  await Bun.write(metadataFile, JSON.stringify(toManifest(results), null, 2));
  console.log(`  Manifest saved to: ${metadataFile}`);

  console.log('\n=== Generation Complete ===');
  console.log(`Generated ${results.length} images`);
  console.log(`Output directory: ${outputDir}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
