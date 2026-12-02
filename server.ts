import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI, Type } from '@google/genai';

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const MASTER_VAULT_PATH = path.resolve(process.cwd(), 'public/master_data/master_vault_seed.json');
const CUSTOM_VAULT_PATH = path.resolve(process.cwd(), 'public/master_data/custom_ingested_vault.json');
const STUDENT_UPLOADS_PATH = path.resolve(process.cwd(), 'public/master_data/student_private_uploads.json');
const ADMIN_VERIFIERS_PATH = path.resolve(process.cwd(), 'public/master_data/admin_verifiers.json');
const PRIMARY_ADMIN_EMAIL = 'ctcollege19@gmail.com';

interface BilingualText {
  en: string;
  hi: string;
  hinglish?: string;
}

interface CustomVaultStore {
  updatedAt: string;
  sources: Array<{
    id: string;
    sourceName: string;
    sourceType: string;
    extractedAt: string;
    subjectCode: string;
    chapterId: string;
    mcqCount: number;
    oneLinerCount: number;
    discardedNoiseSummary: string;
    submittedByStudentName?: string;
  }>;
  chapters: Array<Record<string, unknown>>;
  mcqs: Array<Record<string, unknown>>;
}

interface StudentPrivateUploadRecord {
  id: string;
  ownerId: string;
  ownerName: string;
  ownerEmail: string;
  title: string;
  sourceName: string;
  sourceType: 'file' | 'text' | 'url';
  mimeType: string;
  fileDataUrl?: string;
  rawNotes?: string;
  subjectCode?: string;
  courseHintId?: string;
  discardedNoiseSummary?: string;
  extractedChapter?: Record<string, unknown>;
  extractedMcqs?: Array<Record<string, unknown>>;
  rawFilePurged?: boolean;
  approvalStatus: 'private' | 'pending' | 'approved' | 'rejected';
  adminNote?: string;
  createdAt: string;
  updatedAt: string;
}

interface StudentUploadsStore {
  updatedAt: string;
  items: StudentPrivateUploadRecord[];
}

interface VerifierEntry {
  email: string;
  name: string;
  role: 'admin' | 'verifier';
  addedAt: string;
}

interface VerifiersStore {
  updatedAt: string;
  verifiers: VerifierEntry[];
}

function getAdminPasscode(): string {
  return (process.env.ADMIN_PASSCODE || 'GURUVEXA_ADMIN_2026').trim();
}

function getTokenSecret(): string {
  return (process.env.ADMIN_TOKEN_SECRET || `gv_tok_${getAdminPasscode()}`).trim();
}

function signAdminSessionToken(payload: { email: string; role: 'admin' | 'verifier'; name: string }): string {
  const exp = Date.now() + 1000 * 60 * 60 * 24 * 7; // 7 days
  const body = Buffer.from(JSON.stringify({ ...payload, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', getTokenSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyAdminSessionToken(token: string | undefined): {
  email: string;
  role: 'admin' | 'verifier';
  name: string;
} | null {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.', 2);
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', getTokenSecret()).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      email?: string;
      role?: 'admin' | 'verifier';
      name?: string;
      exp?: number;
    };
    if (!parsed.email || !parsed.exp || Date.now() > parsed.exp) return null;
    return {
      email: parsed.email,
      role: parsed.role === 'admin' ? 'admin' : 'verifier',
      name: parsed.name || parsed.email,
    };
  } catch {
    return null;
  }
}

async function readVerifiersStore(): Promise<VerifiersStore> {
  const envEmails = (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const defaults: VerifierEntry[] = [
    {
      email: PRIMARY_ADMIN_EMAIL,
      name: 'Primary Admin',
      role: 'admin',
      addedAt: '2026-11-20T00:00:00.000Z',
    },
    ...envEmails
      .filter((e) => e !== PRIMARY_ADMIN_EMAIL)
      .map((e) => ({
        email: e,
        name: 'Configured Verifier',
        role: 'verifier' as const,
        addedAt: '2026-11-20T00:00:00.000Z',
      })),
  ];

  try {
    const raw = await fs.readFile(ADMIN_VERIFIERS_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<VerifiersStore>;
    const existing = Array.isArray(parsed.verifiers) ? parsed.verifiers : [];
    const byEmail = new Map<string, VerifierEntry>();
    for (const d of defaults) byEmail.set(d.email.toLowerCase(), d);
    for (const v of existing) {
      if (v.email) {
        byEmail.set(v.email.toLowerCase(), {
          ...v,
          email: v.email.toLowerCase(),
          role: v.email.toLowerCase() === PRIMARY_ADMIN_EMAIL ? 'admin' : v.role === 'admin' ? 'admin' : 'verifier',
        });
      }
    }
    return {
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      verifiers: Array.from(byEmail.values()),
    };
  } catch {
    return {
      updatedAt: new Date().toISOString(),
      verifiers: defaults,
    };
  }
}

async function writeVerifiersStore(store: VerifiersStore): Promise<void> {
  await fs.mkdir(path.dirname(ADMIN_VERIFIERS_PATH), { recursive: true });
  await fs.writeFile(ADMIN_VERIFIERS_PATH, JSON.stringify(store, null, 2), 'utf8');
}

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function readCustomVault(): Promise<CustomVaultStore> {
  try {
    const raw = await fs.readFile(CUSTOM_VAULT_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CustomVaultStore>;
    return {
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
      chapters: Array.isArray(parsed.chapters) ? parsed.chapters : [],
      mcqs: Array.isArray(parsed.mcqs) ? parsed.mcqs : [],
    };
  } catch {
    return {
      updatedAt: new Date().toISOString(),
      sources: [],
      chapters: [],
      mcqs: [],
    };
  }
}

async function writeCustomVault(store: CustomVaultStore): Promise<void> {
  await fs.mkdir(path.dirname(CUSTOM_VAULT_PATH), { recursive: true });
  await fs.writeFile(CUSTOM_VAULT_PATH, JSON.stringify(store, null, 2), 'utf8');
}

async function readStudentUploads(): Promise<StudentUploadsStore> {
  try {
    const raw = await fs.readFile(STUDENT_UPLOADS_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StudentUploadsStore>;
    return {
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      items: Array.isArray(parsed.items) ? parsed.items : [],
    };
  } catch {
    return {
      updatedAt: new Date().toISOString(),
      items: [],
    };
  }
}

async function writeStudentUploads(store: StudentUploadsStore): Promise<void> {
  await fs.mkdir(path.dirname(STUDENT_UPLOADS_PATH), { recursive: true });
  await fs.writeFile(STUDENT_UPLOADS_PATH, JSON.stringify(store, null, 2), 'utf8');
}

async function publishChapterIntoCustomVault(params: {
  chapter: Record<string, unknown>;
  mcqs: Array<Record<string, unknown>>;
  sourceName: string;
  sourceType: string;
  discardedNoiseSummary?: string;
  submittedByStudentName?: string;
}): Promise<CustomVaultStore> {
  const store = await readCustomVault();
  const chapterId = String(params.chapter.id);
  const incomingMcqs = Array.isArray(params.mcqs) ? params.mcqs : [];

  store.chapters = [
    ...store.chapters.filter((ch) => ch.id !== chapterId),
    { ...params.chapter, updatedAt: new Date().toISOString().slice(0, 10) },
  ];
  const mcqIds = new Set(incomingMcqs.map((m) => String(m.id ?? '')));
  store.mcqs = [
    ...store.mcqs.filter((m) => m.chapterId !== chapterId && !mcqIds.has(String(m.id ?? ''))),
    ...incomingMcqs,
  ];

  const oneLinersCount = Array.isArray(params.chapter.oneLiners) ? params.chapter.oneLiners.length : 0;
  store.sources = [
    {
      id: `src_${chapterId}`,
      sourceName: params.sourceName,
      sourceType: params.sourceType,
      extractedAt: new Date().toISOString(),
      subjectCode: String(params.chapter.subjectCode),
      chapterId,
      mcqCount: incomingMcqs.length,
      oneLinerCount: oneLinersCount,
      discardedNoiseSummary: params.discardedNoiseSummary || 'Cleaned headers, page numbers & boilerplate',
      submittedByStudentName: params.submittedByStudentName,
    },
    ...store.sources.filter((s) => s.chapterId !== chapterId),
  ];
  store.updatedAt = new Date().toISOString();
  await writeCustomVault(store);
  return store;
}

function stripHtmlToCleanText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(nav|footer|aside|header|iframe|svg)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h1|h2|h3|h4|h5|h6|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const bilingualSchema = {
  type: Type.OBJECT,
  properties: {
    en: { type: Type.STRING, description: 'Clear English text.' },
    hi: { type: Type.STRING, description: 'Natural Hindi (Devanagari) translation/text.' },
  },
  required: ['en', 'hi'],
};

const extractionResponseSchema = {
  type: Type.OBJECT,
  properties: {
    discardedNoiseSummary: {
      type: Type.STRING,
      description: 'Short summary of watermarks, page numbers, headers/footers, coaching ads, or boilerplate stripped out before extraction.',
    },
    subjectCode: {
      type: Type.STRING,
      description: 'Best matching subjectCode from the provided catalog.',
    },
    subjectName: {
      type: Type.STRING,
      description: 'Clean subject display name.',
    },
    minBand: {
      type: Type.STRING,
      description: 'One of: class1To5, class6To8, class9To10, class11To12, itiPolytechnic, graduation, postGraduation',
    },
    maxBand: {
      type: Type.STRING,
      description: 'One of: class1To5, class6To8, class9To10, class11To12, itiPolytechnic, graduation, postGraduation',
    },
    applicableCourses: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Relevant course IDs from the provided course catalog (e.g. class9, class10, class_6_to_10, class_6_to_12, ug_bsc, dip_vlda, etc.).',
    },
    examIds: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Relevant exam IDs from the provided exam catalog (e.g. iaf_agniveer_x, iaf_agniveer_y, upsc_nda, upsc_cds, upsc_capf_ac, delhi_police_constable, ssc_cgl, etc.).',
    },
    topicTags: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    title: bilingualSchema,
    summary: bilingualSchema,
    bandDepthNotes: {
      type: Type.OBJECT,
      properties: {
        class6To8: bilingualSchema,
        class9To10: bilingualSchema,
        class11To12: bilingualSchema,
        itiPolytechnic: bilingualSchema,
        graduation: bilingualSchema,
      },
      required: ['class9To10'],
    },
    highlights: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          tag: { type: Type.STRING },
          title: bilingualSchema,
          detail: bilingualSchema,
        },
        required: ['tag', 'title', 'detail'],
      },
    },
    oneLiners: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          band: { type: Type.STRING },
          examTag: { type: Type.STRING },
          fact: bilingualSchema,
        },
        required: ['band', 'examTag', 'fact'],
      },
    },
    conceptOrigin: {
      type: Type.OBJECT,
      properties: {
        whyCreated: bilingualSchema,
        howDerived: bilingualSchema,
        realWorldUse: bilingualSchema,
        examShortcut: bilingualSchema,
      },
      required: ['whyCreated', 'howDerived', 'realWorldUse', 'examShortcut'],
    },
    mcqs: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          targetBand: { type: Type.STRING },
          difficulty: { type: Type.STRING },
          questionKind: { type: Type.STRING },
          question: bilingualSchema,
          options: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                label: { type: Type.STRING },
                text: bilingualSchema,
                explanation: bilingualSchema,
              },
              required: ['label', 'text', 'explanation'],
            },
          },
          correctLabel: { type: Type.STRING },
          overallExplanation: bilingualSchema,
          pyqTags: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: ['targetBand', 'difficulty', 'questionKind', 'question', 'options', 'correctLabel', 'overallExplanation'],
      },
    },
  },
  required: [
    'discardedNoiseSummary',
    'subjectCode',
    'subjectName',
    'minBand',
    'maxBand',
    'applicableCourses',
    'examIds',
    'topicTags',
    'title',
    'summary',
    'bandDepthNotes',
    'highlights',
    'oneLiners',
    'conceptOrigin',
    'mcqs',
  ],
};

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '30mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, hasGeminiKey: Boolean(process.env.GEMINI_API_KEY?.trim()) });
  });

  // ADMIN & VERIFIER AUTH ROUTES
  app.post('/api/auth/admin-login', async (req, res) => {
    try {
      const { email, passcode } = req.body as { email?: string; passcode?: string };
      const normalizedEmail = String(email || '').trim().toLowerCase();
      const enteredPasscode = String(passcode || '').trim();
      if (!normalizedEmail || !enteredPasscode) {
        res.status(400).json({ error: 'Admin / Verifier email aur passcode dono zaroori hain.' });
        return;
      }
      if (enteredPasscode !== getAdminPasscode()) {
        res.status(401).json({ error: 'Galat Admin / Verifier passcode.' });
        return;
      }
      const store = await readVerifiersStore();
      const matched = store.verifiers.find((v) => v.email.toLowerCase() === normalizedEmail);
      if (!matched) {
        res.status(403).json({
          error: `Email "${normalizedEmail}" Admin/Verifier list me nahi hai. Primary Admin (${PRIMARY_ADMIN_EMAIL}) se verify karwayein.`,
        });
        return;
      }
      const token = signAdminSessionToken({
        email: matched.email,
        role: matched.role,
        name: matched.name,
      });
      res.json({ ok: true, token, user: matched });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Admin login failed.' });
    }
  });

  app.get('/api/auth/admin-session', async (req, res) => {
    const token = req.header('x-admin-token');
    const session = verifyAdminSessionToken(token);
    if (!session) {
      res.status(401).json({ authenticated: false });
      return;
    }
    const store = await readVerifiersStore();
    const active = store.verifiers.find((v) => v.email.toLowerCase() === session.email.toLowerCase());
    if (!active) {
      res.status(401).json({ authenticated: false });
      return;
    }
    res.json({ authenticated: true, user: active });
  });

  async function requireAdminOrVerifier(
    req: express.Request,
    res: express.Response,
  ): Promise<{ email: string; role: 'admin' | 'verifier'; name: string } | null> {
    const token = req.header('x-admin-token');
    const session = verifyAdminSessionToken(token);
    if (!session) {
      res.status(401).json({ error: 'Admin / Verifier login required.' });
      return null;
    }
    const store = await readVerifiersStore();
    const active = store.verifiers.find((v) => v.email.toLowerCase() === session.email.toLowerCase());
    if (!active) {
      res.status(403).json({ error: 'Your Verifier access has been revoked.' });
      return null;
    }
    return { email: active.email, role: active.role, name: active.name };
  }

  app.get('/api/admin/verifiers', async (req, res) => {
    const caller = await requireAdminOrVerifier(req, res);
    if (!caller) return;
    const store = await readVerifiersStore();
    res.json({ ok: true, verifiers: store.verifiers });
  });

  app.post('/api/admin/verifiers', async (req, res) => {
    const caller = await requireAdminOrVerifier(req, res);
    if (!caller) return;
    if (caller.role !== 'admin') {
      res.status(403).json({ error: 'Sirf Primary Admin naye Verifier add kar sakta hai.' });
      return;
    }
    const { email, name } = req.body as { email?: string; name?: string };
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized || !normalized.includes('@')) {
      res.status(400).json({ error: 'Valid verifier email darj karein.' });
      return;
    }
    const store = await readVerifiersStore();
    const role: 'admin' | 'verifier' = normalized === PRIMARY_ADMIN_EMAIL ? 'admin' : 'verifier';
    const nextEntry: VerifierEntry = {
      email: normalized,
      name: String(name || normalized.split('@')[0]).trim(),
      role,
      addedAt: new Date().toISOString(),
    };
    store.verifiers = [
      ...store.verifiers.filter((v) => v.email.toLowerCase() !== normalized),
      nextEntry,
    ];
    store.updatedAt = new Date().toISOString();
    await writeVerifiersStore(store);
    res.json({ ok: true, verifiers: store.verifiers });
  });

  app.delete('/api/admin/verifiers/:email', async (req, res) => {
    const caller = await requireAdminOrVerifier(req, res);
    if (!caller) return;
    if (caller.role !== 'admin') {
      res.status(403).json({ error: 'Sirf Primary Admin verifier hata sakta hai.' });
      return;
    }
    const target = decodeURIComponent(req.params.email).trim().toLowerCase();
    if (target === PRIMARY_ADMIN_EMAIL) {
      res.status(400).json({ error: 'Primary Admin account remove nahi kiya ja sakta.' });
      return;
    }
    const store = await readVerifiersStore();
    store.verifiers = store.verifiers.filter((v) => v.email.toLowerCase() !== target);
    store.updatedAt = new Date().toISOString();
    await writeVerifiersStore(store);
    res.json({ ok: true, verifiers: store.verifiers });
  });

  app.get('/api/vault/ingested', async (_req, res) => {
    try {
      const store = await readCustomVault();
      res.json(store);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load ingested vault.' });
    }
  });

  app.post('/api/vault/ingested', async (req, res) => {
    const caller = await requireAdminOrVerifier(req, res);
    if (!caller) return;
    try {
      const body = req.body as {
        chapter?: Record<string, unknown>;
        mcqs?: Array<Record<string, unknown>>;
        sourceName?: string;
        sourceType?: string;
        discardedNoiseSummary?: string;
      };
      if (!body.chapter || typeof body.chapter.id !== 'string' || typeof body.chapter.subjectCode !== 'string') {
        res.status(400).json({ error: 'Valid chapter payload with id and subjectCode is required.' });
        return;
      }

      const store = await publishChapterIntoCustomVault({
        chapter: body.chapter,
        mcqs: Array.isArray(body.mcqs) ? body.mcqs : [],
        sourceName: String(body.sourceName || body.chapter.subjectName || 'Uploaded Source'),
        sourceType: String(body.sourceType || 'text'),
        discardedNoiseSummary: body.discardedNoiseSummary,
      });
      res.json({ ok: true, store });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save ingested chapter.' });
    }
  });

  app.delete('/api/vault/ingested/:chapterId', async (req, res) => {
    const caller = await requireAdminOrVerifier(req, res);
    if (!caller) return;
    try {
      const { chapterId } = req.params;
      const store = await readCustomVault();
      store.chapters = store.chapters.filter((ch) => ch.id !== chapterId);
      store.mcqs = store.mcqs.filter((m) => m.chapterId !== chapterId);
      store.sources = store.sources.filter((s) => s.chapterId !== chapterId);
      store.updatedAt = new Date().toISOString();
      await writeCustomVault(store);
      res.json({ ok: true, store });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete ingested item.' });
    }
  });

  // PRIVATE PER-STUDENT UPLOADS (STRICT ownerId ISOLATION)
  app.get('/api/student-uploads', async (req, res) => {
    try {
      const ownerId = String(req.query.ownerId || '').trim();
      if (!ownerId) {
        res.status(400).json({ error: 'ownerId is required to fetch private student uploads.' });
        return;
      }
      const store = await readStudentUploads();
      const myItems = store.items.filter((item) => item.ownerId === ownerId);
      res.json({ ok: true, items: myItems });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load student uploads.' });
    }
  });

  app.post('/api/student-uploads', async (req, res) => {
    try {
      const body = req.body as Partial<StudentPrivateUploadRecord>;
      const ownerId = String(body.ownerId || '').trim();
      if (!ownerId) {
        res.status(400).json({ error: 'Student login (ownerId) is required.' });
        return;
      }
      if (!body.sourceName && !body.title && !body.rawNotes) {
        res.status(400).json({ error: 'Please select a PDF/Image/File or enter study notes.' });
        return;
      }

      const now = new Date().toISOString();
      const id = `stu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const hasExtractedData = Boolean(body.extractedChapter && typeof body.extractedChapter === 'object');
      const record: StudentPrivateUploadRecord = {
        id,
        ownerId,
        ownerName: String(body.ownerName || 'Student'),
        ownerEmail: String(body.ownerEmail || ''),
        title: String(body.title || body.sourceName || 'My Uploaded Study File'),
        sourceName: String(body.sourceName || 'Uploaded File'),
        sourceType: body.sourceType === 'url' || body.sourceType === 'text' ? body.sourceType : 'file',
        mimeType: String(body.mimeType || 'text/plain'),
        // Zero-bloat policy: once clean extracted data is ready, automatically purge raw file/text blob!
        fileDataUrl: !hasExtractedData && typeof body.fileDataUrl === 'string' ? body.fileDataUrl : undefined,
        rawNotes: !hasExtractedData && typeof body.rawNotes === 'string' ? body.rawNotes : undefined,
        subjectCode: typeof body.subjectCode === 'string' ? body.subjectCode : undefined,
        courseHintId: typeof body.courseHintId === 'string' ? body.courseHintId : undefined,
        discardedNoiseSummary:
          typeof body.discardedNoiseSummary === 'string' ? body.discardedNoiseSummary : undefined,
        extractedChapter: hasExtractedData ? body.extractedChapter : undefined,
        extractedMcqs: Array.isArray(body.extractedMcqs) ? body.extractedMcqs : undefined,
        rawFilePurged: hasExtractedData,
        approvalStatus: 'private',
        createdAt: now,
        updatedAt: now,
      };

      const store = await readStudentUploads();
      store.items = [record, ...store.items];
      store.updatedAt = now;
      await writeStudentUploads(store);

      res.json({ ok: true, item: record });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save private upload.' });
    }
  });

  app.patch('/api/student-uploads/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const body = req.body as {
        ownerId?: string;
        extractedChapter?: Record<string, unknown>;
        extractedMcqs?: Array<Record<string, unknown>>;
        discardedNoiseSummary?: string;
        subjectCode?: string;
      };
      const ownerId = String(body.ownerId || '').trim();
      const store = await readStudentUploads();
      const idx = store.items.findIndex((x) => x.id === id);
      if (idx === -1) {
        res.status(404).json({ error: 'Private upload not found.' });
        return;
      }
      if (ownerId && store.items[idx].ownerId !== ownerId) {
        res.status(403).json({ error: 'Access denied for this upload.' });
        return;
      }

      const nextExtracted = body.extractedChapter ?? store.items[idx].extractedChapter;
      const shouldPurgeRaw = Boolean(nextExtracted);
      store.items[idx] = {
        ...store.items[idx],
        extractedChapter: nextExtracted,
        extractedMcqs: body.extractedMcqs ?? store.items[idx].extractedMcqs,
        discardedNoiseSummary: body.discardedNoiseSummary ?? store.items[idx].discardedNoiseSummary,
        subjectCode: body.subjectCode ?? store.items[idx].subjectCode,
        fileDataUrl: shouldPurgeRaw ? undefined : store.items[idx].fileDataUrl,
        rawNotes: shouldPurgeRaw ? undefined : store.items[idx].rawNotes,
        rawFilePurged: shouldPurgeRaw ? true : store.items[idx].rawFilePurged,
        updatedAt: new Date().toISOString(),
      };
      store.updatedAt = new Date().toISOString();
      await writeStudentUploads(store);
      res.json({ ok: true, item: store.items[idx] });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update upload.' });
    }
  });

  app.post('/api/student-uploads/:id/submit', async (req, res) => {
    try {
      const { id } = req.params;
      const { ownerId } = req.body as { ownerId?: string };
      const store = await readStudentUploads();
      const idx = store.items.findIndex((x) => x.id === id);
      if (idx === -1) {
        res.status(404).json({ error: 'Private upload not found.' });
        return;
      }
      if (!ownerId || store.items[idx].ownerId !== ownerId) {
        res.status(403).json({ error: 'Only the upload owner can submit this file for Admin review.' });
        return;
      }
      store.items[idx] = {
        ...store.items[idx],
        approvalStatus: 'pending',
        adminNote: undefined,
        updatedAt: new Date().toISOString(),
      };
      store.updatedAt = new Date().toISOString();
      await writeStudentUploads(store);
      res.json({ ok: true, item: store.items[idx] });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to submit for approval.' });
    }
  });

  app.delete('/api/student-uploads/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const ownerId = String(req.query.ownerId || '').trim();
      const store = await readStudentUploads();
      const existing = store.items.find((x) => x.id === id);
      if (!existing) {
        res.status(404).json({ error: 'Upload not found.' });
        return;
      }
      if (!ownerId || existing.ownerId !== ownerId) {
        res.status(403).json({ error: 'Only the owner student can delete this private upload.' });
        return;
      }
      store.items = store.items.filter((x) => x.id !== id);
      store.updatedAt = new Date().toISOString();
      await writeStudentUploads(store);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete private upload.' });
    }
  });

  // ADMIN APPROVAL QUEUE (Requires Admin/Verifier Login + Only shows submitted items)
  app.get('/api/admin/submissions', async (req, res) => {
    const caller = await requireAdminOrVerifier(req, res);
    if (!caller) return;
    try {
      const store = await readStudentUploads();
      const submitted = store.items.filter((item) => item.approvalStatus !== 'private');
      res.json({ ok: true, submissions: submitted });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load admin submissions.' });
    }
  });

  app.post('/api/admin/submissions/:id/approve', async (req, res) => {
    const caller = await requireAdminOrVerifier(req, res);
    if (!caller) return;
    try {
      const { id } = req.params;
      const { overrideSubjectCode, overrideCourses, adminNote } = req.body as {
        overrideSubjectCode?: string;
        overrideCourses?: string[];
        adminNote?: string;
      };
      const store = await readStudentUploads();
      const idx = store.items.findIndex((x) => x.id === id);
      if (idx === -1) {
        res.status(404).json({ error: 'Submission not found.' });
        return;
      }
      const item = store.items[idx];
      if (!item.extractedChapter) {
        res.status(400).json({
          error: 'Is student upload se abhi clean structured data extract nahi hua hai. Pehle "Clean & Extract with AI" chalayein phir Approve karein.',
        });
        return;
      }

      const chapterToPublish: Record<string, unknown> = {
        ...item.extractedChapter,
        subjectCode: overrideSubjectCode || item.extractedChapter.subjectCode || item.subjectCode || 'GS_STATIC_GK',
        applicableCourses:
          Array.isArray(overrideCourses) && overrideCourses.length > 0
            ? overrideCourses
            : item.extractedChapter.applicableCourses,
      };
      const mcqsToPublish = (item.extractedMcqs ?? []).map((m) => ({
        ...m,
        subjectCode: chapterToPublish.subjectCode,
      }));

      const customVault = await publishChapterIntoCustomVault({
        chapter: chapterToPublish,
        mcqs: mcqsToPublish,
        sourceName: `${item.sourceName} (Approved by ${caller.name} from ${item.ownerName})`,
        sourceType: item.sourceType,
        discardedNoiseSummary: item.discardedNoiseSummary,
        submittedByStudentName: item.ownerName,
      });

      // Automatically purge any raw uploaded file/notes now that clean structured data is merged
      store.items[idx] = {
        ...item,
        extractedChapter: chapterToPublish,
        extractedMcqs: mcqsToPublish,
        fileDataUrl: undefined,
        rawNotes: undefined,
        rawFilePurged: true,
        approvalStatus: 'approved',
        adminNote: adminNote || `Approved by ${caller.email} & merged into Master Vault`,
        updatedAt: new Date().toISOString(),
      };
      store.updatedAt = new Date().toISOString();
      await writeStudentUploads(store);

      res.json({ ok: true, item: store.items[idx], vaultStore: customVault });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Approval failed.' });
    }
  });

  app.post('/api/admin/submissions/:id/reject', async (req, res) => {
    const caller = await requireAdminOrVerifier(req, res);
    if (!caller) return;
    try {
      const { id } = req.params;
      const { adminNote } = req.body as { adminNote?: string };
      const store = await readStudentUploads();
      const idx = store.items.findIndex((x) => x.id === id);
      if (idx === -1) {
        res.status(404).json({ error: 'Submission not found.' });
        return;
      }
      store.items[idx] = {
        ...store.items[idx],
        approvalStatus: 'rejected',
        adminNote: adminNote || 'Needs clearer notes or syllabus relevance before Master Vault publish.',
        updatedAt: new Date().toISOString(),
      };
      store.updatedAt = new Date().toISOString();
      await writeStudentUploads(store);
      res.json({ ok: true, item: store.items[idx] });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Reject failed.' });
    }
  });

  app.post('/api/ingest/extract', async (req, res) => {
    const ai = getAiClient();
    if (!ai) {
      res.status(503).json({
        error: 'GEMINI_API_KEY is not configured. Please add your Gemini API key in Settings > Secrets to extract PDF/source files.',
      });
      return;
    }

    try {
      const {
        sourceType,
        fileBase64,
        mimeType,
        fileName,
        rawText,
        sourceUrl,
        hintSubjectCode,
        hintCourseIds,
        hintExamIds,
      } = req.body as {
        sourceType?: 'file' | 'text' | 'url';
        fileBase64?: string;
        mimeType?: string;
        fileName?: string;
        rawText?: string;
        sourceUrl?: string;
        hintSubjectCode?: string;
        hintCourseIds?: string[];
        hintExamIds?: string[];
      };

      const seedRaw = await fs.readFile(MASTER_VAULT_PATH, 'utf8');
      const seed = JSON.parse(seedRaw) as {
        subjectCatalog: Array<{ code: string; title: BilingualText; macroGroup: string }>;
        academicCourseCatalog: Array<{ id: string; label: string; category: string }>;
        exams: Array<{ id: string; name: string; sector: string }>;
      };

      const subjectList = seed.subjectCatalog
        .map((s) => `${s.code} (${s.title.en} | ${s.macroGroup})`)
        .join(', ');
      const courseList = seed.academicCourseCatalog
        .map((c) => `${c.id} (${c.label})`)
        .join(', ');
      const examList = seed.exams
        .map((e) => `${e.id} (${e.name})`)
        .join(', ');

      const parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> = [];
      let sourceDisplayName = fileName || 'Pasted Study Source';

      if (sourceType === 'url') {
        if (!sourceUrl || !/^https?:\/\//i.test(sourceUrl.trim())) {
          res.status(400).json({ error: 'Please provide a valid http:// or https:// URL.' });
          return;
        }
        const trimmedUrl = sourceUrl.trim();
        sourceDisplayName = trimmedUrl;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
          const upstream = await fetch(trimmedUrl, {
            signal: controller.signal,
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GuruvexaMasterExtractor/1.0)' },
          });
          if (!upstream.ok) {
            res.status(400).json({ error: `Could not fetch URL (HTTP ${upstream.status}). Try downloading the PDF or pasting the text directly.` });
            return;
          }
          const contentType = upstream.headers.get('content-type') || '';
          if (contentType.includes('application/pdf')) {
            const buf = Buffer.from(await upstream.arrayBuffer());
            if (buf.byteLength > 18 * 1024 * 1024) {
              res.status(400).json({ error: 'Remote PDF exceeds 18 MB limit.' });
              return;
            }
            parts.push({
              inlineData: {
                mimeType: 'application/pdf',
                data: buf.toString('base64'),
              },
            });
          } else {
            const bodyText = await upstream.text();
            const cleaned = stripHtmlToCleanText(bodyText).slice(0, 60000);
            if (!cleaned || cleaned.length < 40) {
              res.status(400).json({ error: 'No readable educational text found at that URL.' });
              return;
            }
            parts.push({ text: `CLEANED WEB SOURCE TEXT (${trimmedUrl}):\n\n${cleaned}` });
          }
        } finally {
          clearTimeout(timeout);
        }
      } else if (sourceType === 'file') {
        if (!fileBase64 || !mimeType) {
          res.status(400).json({ error: 'Missing fileBase64 or mimeType for file extraction.' });
          return;
        }
        if (mimeType.startsWith('text/') || mimeType === 'application/json' || mimeType === 'text/csv') {
          const decodedText = Buffer.from(fileBase64, 'base64').toString('utf8').slice(0, 65000);
          parts.push({ text: `UPLOADED TEXT/CSV SOURCE (${fileName || 'file'}):\n\n${decodedText}` });
        } else {
          parts.push({
            inlineData: {
              mimeType,
              data: fileBase64,
            },
          });
        }
      } else {
        const textBody = (rawText || '').trim();
        if (textBody.length < 20) {
          res.status(400).json({ error: 'Please paste at least 20 characters of study material, notes, syllabus, or questions.' });
          return;
        }
        parts.push({ text: `RAW SOURCE TEXT:\n\n${textBody.slice(0, 65000)}` });
      }

      const systemPrompt = `You are the Guruvexa AI Universal Master Data Cleaner & Structurer.
Your job is to ingest any raw PDF, scanned page, web article, textbook chapter, or notes and extract ONLY pure, clean, verified educational content—completely discarding noise such as page numbers, coaching centre watermarks, "Downloaded from..." footers, website menus, advertisements, copyright clutter, and decorative headers.

CRITICAL RULES:
1. Extract ONLY real concepts, formulas, definitions, facts, and questions present in or directly grounded in the source. Mention specifically what noise was removed in discardedNoiseSummary.
2. Output strictly bilingual (natural English + accurate Hindi Devanagari) for title, summary, bandDepthNotes, highlights, oneLiners, conceptOrigin, and MCQs.
3. Choose the single best matching subjectCode ONLY from this allowed list:
   [${subjectList}]
4. Choose relevant applicableCourses ONLY from this allowed list:
   [${courseList}]
5. Choose relevant examIds ONLY from this allowed list:
   [${examList}]
6. Depth bands must use ONLY: class1To5, class6To8, class9To10, class11To12, itiPolytechnic, graduation, postGraduation.
7. Generate 3-5 structured highlights, 5-8 crisp oneLiners (each with band, examTag, and bilingual fact), a 4-part conceptOrigin, and 4-6 high-yield MCQs/PYQs (options A, B, C, D with per-option explanations, difficulty in [easy, moderate, hard, examTrap], questionKind in [pyq, practice, conceptCheck]).
${hintSubjectCode ? `User hint preferred subjectCode: ${hintSubjectCode}` : ''}
${hintCourseIds?.length ? `User hint preferred courseIds: ${hintCourseIds.join(', ')}` : ''}
${hintExamIds?.length ? `User hint preferred examIds: ${hintExamIds.join(', ')}` : ''}`;

      parts.push({
        text: 'Clean the noise from this source and extract structured bilingual Master Data JSON matching the schema.',
      });

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: { parts },
        config: {
          systemInstruction: systemPrompt,
          responseMimeType: 'application/json',
          responseSchema: extractionResponseSchema,
        },
      });

      const rawJson = (response.text ?? '').trim();
      if (!rawJson) {
        res.status(502).json({ error: 'Gemini returned an empty response. Please try a clearer source or smaller PDF excerpt.' });
        return;
      }

      const extracted = JSON.parse(rawJson) as Record<string, unknown>;
      const validSubjectCodes = new Set(seed.subjectCatalog.map((s) => s.code));
      const validCourseIds = new Set(seed.academicCourseCatalog.map((c) => c.id));
      const validExamIds = new Set(seed.exams.map((e) => e.id));
      const validBands = new Set([
        'class1To5',
        'class6To8',
        'class9To10',
        'class11To12',
        'itiPolytechnic',
        'graduation',
        'postGraduation',
      ]);

      const slug = `${Date.now().toString(36)}`;
      const safeSubjectCode =
        typeof extracted.subjectCode === 'string' && validSubjectCodes.has(extracted.subjectCode)
          ? extracted.subjectCode
          : hintSubjectCode && validSubjectCodes.has(hintSubjectCode)
            ? hintSubjectCode
            : 'GS_STATIC_GK';

      const matchedSub = seed.subjectCatalog.find((s) => s.code === safeSubjectCode);
      const safeCourses = Array.isArray(extracted.applicableCourses)
        ? extracted.applicableCourses.filter((id): id is string => typeof id === 'string' && validCourseIds.has(id))
        : [];
      const safeExams = Array.isArray(extracted.examIds)
        ? extracted.examIds.filter((id): id is string => typeof id === 'string' && validExamIds.has(id))
        : [];

      const chapterId = `ch_ingested_${safeSubjectCode.toLowerCase()}_${slug}`;
      const rawHighlights = Array.isArray(extracted.highlights) ? extracted.highlights : [];
      const rawOneLiners = Array.isArray(extracted.oneLiners) ? extracted.oneLiners : [];
      const rawMcqs = Array.isArray(extracted.mcqs) ? extracted.mcqs : [];

      const chapter = {
        id: chapterId,
        subjectCode: safeSubjectCode,
        subjectName: matchedSub?.title.en || String(extracted.subjectName || safeSubjectCode),
        sortOrder: 900 + Math.floor(Date.now() % 10000),
        title: extracted.title,
        summary: extracted.summary,
        minBand: validBands.has(String(extracted.minBand)) ? extracted.minBand : 'class9To10',
        maxBand: validBands.has(String(extracted.maxBand)) ? extracted.maxBand : 'graduation',
        bandDepthNotes: extracted.bandDepthNotes || {},
        highlights: rawHighlights.map((hl: Record<string, unknown>, idx: number) => ({
          id: `${chapterId}_hl_${idx + 1}`,
          tag: String(hl.tag || 'Extracted Point'),
          title: hl.title,
          detail: hl.detail,
        })),
        oneLiners: rawOneLiners.map((ol: Record<string, unknown>, idx: number) => ({
          id: `${chapterId}_ol_${idx + 1}`,
          band: validBands.has(String(ol.band)) ? ol.band : 'class9To10',
          examTag: String(ol.examTag || 'Extracted Fact'),
          fact: ol.fact,
        })),
        conceptOrigin: extracted.conceptOrigin,
        topicTags: Array.isArray(extracted.topicTags) ? extracted.topicTags : [],
        applicableCourses:
          safeCourses.length > 0
            ? safeCourses
            : hintCourseIds?.length
              ? hintCourseIds
              : ['class_6_to_10', 'class_6_to_12'],
        officialSources: [
          {
            portalName: `Cleaned Source: ${sourceDisplayName}`,
            url: /^https?:\/\//i.test(sourceDisplayName) ? sourceDisplayName : 'https://ncert.nic.in/',
            referenceNote: String(extracted.discardedNoiseSummary || 'Noise-cleaned extracted data'),
            verifiedDate: new Date().toISOString().slice(0, 10),
          },
        ],
        isCurrentAffairs: safeSubjectCode === 'CURRENT_AFFAIRS',
        updatedAt: new Date().toISOString().slice(0, 10),
      };

      const mcqs = rawMcqs.map((m: Record<string, unknown>, idx: number) => ({
        id: `${chapterId}_mcq_${idx + 1}`,
        chapterId,
        subjectCode: safeSubjectCode,
        targetBand: validBands.has(String(m.targetBand)) ? m.targetBand : 'class9To10',
        difficulty: ['easy', 'moderate', 'hard', 'examTrap'].includes(String(m.difficulty))
          ? m.difficulty
          : 'moderate',
        questionKind: ['pyq', 'practice', 'conceptCheck'].includes(String(m.questionKind))
          ? m.questionKind
          : 'practice',
        questionFormat: 'mcq4',
        question: m.question,
        options: Array.isArray(m.options) ? m.options : [],
        correctLabel: String(m.correctLabel || 'A'),
        overallExplanation: m.overallExplanation,
        pyqTags: Array.isArray(m.pyqTags) && m.pyqTags.length > 0 ? m.pyqTags : ['Extracted Source'],
        examIds: safeExams.length > 0 ? safeExams : hintExamIds || ['ssc_cgl'],
        isCurrentAffairs: safeSubjectCode === 'CURRENT_AFFAIRS',
      }));

      res.json({
        ok: true,
        sourceName: sourceDisplayName,
        sourceType: sourceType || 'text',
        discardedNoiseSummary: String(extracted.discardedNoiseSummary || ''),
        chapter,
        mcqs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Extraction failed.';
      res.status(500).json({ error: msg });
    }
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Guruvexa server listening on http://${HOST}:${PORT} (${isProd ? 'production' : 'development'})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
