import type { Env, Message } from './types';
import { digest, now } from './security';
import { messageText } from './security';

// ---------------------------------------------------------------------------
// Weighted short-feature library.
//
// Only short entries are stored (phrase / promoted @account / domain / code
// fingerprint / image description term / image fingerprint / behaviour),
// never whole ad copy or images. Exact fingerprints are stored hashed.
// Matching looks up only tokens actually present in the message via the
// (type, value_hash) index — never a full-table scan — and stops early once
// enough weight is collected, to stay inside the free-plan CPU budget.
// ---------------------------------------------------------------------------

export type FeatureType =
  | 'phrase'
  | 'account'
  | 'domain'
  | 'code'
  | 'image_desc'
  | 'image_fp'
  | 'text_hash'
  | 'behavior';

export interface ExtractedFeature {
  type: FeatureType;
  /** Short human-readable value for phrase/account/domain; '' for hashed-only. */
  value: string;
  /** Normalized lookup key (pre-hash). */
  key: string;
  weight: number;
  /** Exact fingerprints (promoted account, known domain, same poster/code). */
  exact: boolean;
}

export interface FeatureHit extends ExtractedFeature {
  id: string;
  storedWeight: number;
}

// Generic ad phrases shipped as the public seed. Deliberately generic
// marketing vocabulary, not anyone's intercepted data.
export const GENERIC_PHRASES: [string, number][] = [
  ['引流机器人', 50], ['号源批发', 45], ['飞机号', 35], ['涨粉', 30],
  ['刷粉', 35], ['刷量', 30], ['月活', 25], ['浏览量', 20],
  ['点赞互动', 25], ['博彩', 45], ['赌场', 40], ['刷单', 40],
  ['兼职赚钱', 35], ['日赚', 35], ['代充', 30], ['贷款秒批', 40],
  ['色情', 30], ['约炮', 45], ['裸聊', 45], ['卖号', 40],
  ['接码', 30], ['群发', 30], ['推广合作', 25], ['招商代理', 30],
  ['稳赚', 35], ['回本', 25], ['上分', 30], ['下分', 30],
];

// Exact-fingerprint seed, exported from a live deployment's confirmed
// library and published hash-only: promoted @accounts and ad domains are
// never printed in plain text (that would advertise them), matching works
// on the hash. Values stay empty in the database; the panel shows the type
// and hash prefix. Weights are the live library's weights.
export const SEED_FINGERPRINTS: [FeatureType, string, number][] = [
  ['account', '0ad28019d1224fe00a05a771df30e3e9', 100],
  ['account', '1ba3decf45b0a5f8b8e7c1affc525b6b', 100],
  ['account', '342099e5d686ce1049d1a5091b23165a', 100],
  ['account', '3493a14efd842c31f0e3b48883f05b26', 100],
  ['account', '532818db55a0844574299e206fc9b3fe', 100],
  ['account', '8685f9683809e0fd566c20561dfd67c3', 100],
  ['account', 'acd34e5e6f1044caf29246186ac0a372', 100],
  ['account', 'e1ecb8edf0b6cd78da7f04358067fbea', 100],
  ['account', 'e21b4d1ae1cce1dcfd3a49227a54bb8c', 100],
  ['account', 'f5977dc5d03f996143715789cfc17dea', 100],
  ['account', 'f9a5b54e2d8a3fff1316e0163d8e56d4', 100],
  ['domain', 'c38c7a3263201dc3a1b37a1c49b86705', 80],
];

// Candidate seed from the same library: seen once, not yet confirmed.
// Imported into the candidate pool with one prior source, so one more
// distinct local sighting promotes it. Hash-only, same as above.
export const SEED_CANDIDATES: [FeatureType, string, number][] = [
  ['account', '000f1418318766acc2d9f1bad0454d45', 100],
  ['account', '00897f7a9bd86c4c9877bbaf0655ebc7', 100],
  ['account', '15121dcc4b5c207dece8d55c0421e2e3', 100],
  ['account', '157c450775d5253b619b96ff68926893', 100],
  ['account', '170deaa74bdc597ca9d21b44ca43b741', 100],
  ['account', '197e9669351005f90e7506eaa1a62514', 100],
  ['account', '2c0ec4cf6ac244c5bdb249aa245ef9f4', 100],
  ['account', '2f04a3513434ef3563d1df12b93d9937', 100],
  ['account', '31bd9cddebcd3d55adf5b0e29e3e122b', 100],
  ['account', '3326094251a831617c16539550b5af40', 100],
  ['account', '563aec94fb743076a0b1d64bd5da6758', 100],
  ['account', '6ae35c967f58bbc5cf42bb0cf3a5b320', 100],
  ['account', '6d5b410224e546baf15654ff1d6d615b', 100],
  ['account', '7557af19b835c949bdf08b94e7ddec11', 100],
  ['account', '7b11265f800bd15cd1c7f1b913634f1b', 100],
  ['account', '8d12fc328ffee43e3e59277acebbac87', 100],
  ['account', '9c5693f22114d09d838bbfefd9fa73f7', 100],
  ['account', '9eccf0f828a0ed01061b653c8d9caac0', 100],
  ['account', '9fca201cf2daea14a5ef490d0420b255', 100],
  ['account', 'a23efdd6a337bea5cdc5ee7214bdd6d1', 100],
  ['account', 'a38c54893f3371e7401fdea128bb41ed', 100],
  ['account', 'a631d9a88d2e7929a27d19a56f13106e', 100],
  ['account', 'a82ebf1812b264532f7eeaf5100af73f', 100],
  ['account', 'a9a9b2a2aba275884b34e506ec0b841e', 100],
  ['account', 'b94c5a8da1c31b89e31e5f7952a2396b', 100],
  ['account', 'bfd766aa7a3ead0d5137edd6e593c911', 100],
  ['account', 'd1ca070d3c556a43894ffba5acaaa27a', 100],
  ['account', 'd63b4da9cbea896dc1a3ebab134fd0d2', 100],
  ['account', 'f70a63efd06527f3d707d6d472cfe100', 100],
  ['account', 'f726997940899664c49869d81dfab7d1', 100],
  ['account', 'f7cb68522cbdd122da1d9e5d07393b1d', 100],
  ['domain', '034a2a0607f31435db23bf07237eb4e7', 80],
  ['domain', '5b8244ea5918ca6e8f7b3c80d56856a6', 80],
  ['domain', 'fdc25342e7d2d7efe2e125587e2ee112', 80],
];

const GENERIC_CODES = new Set([
  'VIP666', 'VIP888', '666666', '888888', '123456', 'ABC123', 'TEST01',
  'HELLO1', 'WELCOME', 'ADMIN1', 'OKOKOK', 'AAAAAA', '111111',
]);

/** Normalize text for matching: NFKC, lowercase, strip zero-width and
 * separators inserted between characters (拆字), fold common homoglyphs. */
export function normalizeText(input: string): string {
  return input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200b-\u200d\ufeff\u00ad]/g, '')
    .replace(/[аеоірсху]/g, (c) =>
      ({ а: 'a', е: 'e', о: 'o', і: 'i', р: 'p', с: 'c', х: 'x', у: 'y' })[c] || c,
    );
}
export function compactText(input: string): string {
  return normalizeText(input).replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** Code-like token: 4-10 chars, letters+digits mix (or all-caps word),
 * after removing spaces/symbols/case. Returns normalized code or null. */
export function extractCode(text: string): string | null {
  const compact = text.replace(/[\s\-_·.]+/g, '');
  if (!/^[A-Za-z0-9]{4,10}$/.test(compact)) return null;
  const code = compact.toUpperCase();
  const hasLetter = /[A-Z]/.test(code);
  const hasDigit = /[0-9]/.test(code);
  if (!hasLetter) return null; // pure numbers are amounts/phones, not codes
  if (!hasDigit && code.length < 6) return null; // short plain words
  if (/^(.)\1+$/.test(code)) return null;
  return code;
}
export function isGenericCode(code: string): boolean {
  return GENERIC_CODES.has(code) || /^(VIP|TEST|HELLO|WELCOME)/.test(code);
}
/** Entropy-ish check for same-code fingerprinting: mixed classes, not a
 * keyboard walk or repeated pattern. */
export function isHighEntropyCode(code: string): boolean {
  if (isGenericCode(code) || code.length < 5) return false;
  const classes =
    Number(/[A-Z]/.test(code)) + Number(/[0-9]/.test(code));
  if (classes < 2) return false;
  if (/^(012|123|234|345|456|567|678|789|abc|bcd|cde|def)/i.test(code)) return false;
  return new Set(code).size >= 4;
}

/** Find a code embedded in a short sentence, e.g. "码是 K7X2 P9 记得填". */
export function findEmbeddedCode(text: string): string | null {
  if ([...text].length > 40) return null;
  for (const token of text.split(/[\s,，。:：;；]+/)) {
    const code = extractCode(token);
    if (code) return code;
  }
  const joined = extractCode(text.replace(/[^A-Za-z0-9]/g, ''));
  return joined;
}

export interface LinkInfo {
  url: string;
  domain: string;
  isGroup: boolean;
}
export function extractLinks(message: Message): LinkInfo[] {
  const text = `${message.text || ''}\n${message.caption || ''}`;
  const out: LinkInfo[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    let url = raw.trim().replace(/[),，。]+$/, '');
    if (!url) return;
    if (!/^https?:\/\//i.test(url) && !/^tg:\/\//i.test(url)) url = `https://${url}`;
    let domain = '';
    try {
      domain = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      return;
    }
    if (!domain || seen.has(url)) return;
    seen.add(url);
    out.push({
      url,
      domain,
      isGroup: domain === 't.me' || domain === 'telegram.me' || url.startsWith('tg://'),
    });
  };
  for (const m of text.matchAll(/(?:https?:\/\/|tg:\/\/)[^\s<>"']+/gi)) push(m[0]);
  for (const m of text.matchAll(/\b(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,}(?:\/[^\s<>"']*)?/gi))
    push(m[0]);
  for (const e of [...(message.entities || []), ...(message.caption_entities || [])]) {
    if (e.type === 'text_link' && typeof e.url === 'string') push(e.url);
    if (e.type === 'url' && typeof e.offset === 'number' && typeof e.length === 'number') {
      const src = message.text || message.caption || '';
      push(src.slice(e.offset, e.offset + e.length));
    }
  }
  return out;
}

export function extractMentions(text: string): string[] {
  return [...new Set([...text.matchAll(/@([A-Za-z][A-Za-z0-9_]{3,31})/g)].map((m) =>
    m[1].toLowerCase(),
  ))];
}

/** Image fingerprints: Telegram file_unique_id is stable for the same file
 * across accounts. No image decoding in the Worker (CPU budget). */
export function imageFingerprints(message: Message): string[] {
  const ids = new Set<string>();
  const add = (o: unknown) => {
    const id = (o as { file_unique_id?: string } | undefined)?.file_unique_id;
    if (id) ids.add(id);
  };
  for (const p of message.photo || []) add(p);
  add(message.document);
  add(message.video?.thumbnail);
  add(message.animation?.thumbnail);
  add(message.sticker);
  add(message.video_note?.thumbnail);
  return [...ids];
}

const PHRASE_STOP = new Set(['的', '了', '老板', '你好', '在吗', '谢谢', '请问', '这个', '那个']);

/** Rule-based extraction of candidate features from message text.
 * `ownUsername` (the visitor's own @name) is never a feature. */
export function extractFeatures(
  message: Message,
  opts: { ownUsername?: string; imageDescTerms?: string[] } = {},
): ExtractedFeature[] {
  const text = messageText(message);
  const normalized = normalizeText(text);
  const compact = compactText(text);
  const out: ExtractedFeature[] = [];
  const seen = new Set<string>();
  const add = (f: ExtractedFeature) => {
    const k = `${f.type}:${f.key}`;
    if (seen.has(k) || !f.key) return;
    seen.add(k);
    out.push(f);
  };
  for (const name of extractMentions(text)) {
    if (opts.ownUsername && name === opts.ownUsername.toLowerCase()) continue;
    add({ type: 'account', value: `@${name}`, key: name, weight: 100, exact: true });
  }
  for (const link of extractLinks(message)) {
    if (link.isGroup) continue; // t.me itself is not an ad domain
    add({ type: 'domain', value: link.domain, key: link.domain, weight: 80, exact: true });
  }
  const code = extractCode((message.text || '').trim()) || findEmbeddedCode(message.text || '');
  if (code && !isGenericCode(code))
    add({ type: 'code', value: '', key: code, weight: 60, exact: true });
  for (const [phrase, weight] of GENERIC_PHRASES) {
    if (normalized.includes(phrase) || compact.includes(compactText(phrase)))
      add({ type: 'phrase', value: phrase, key: phrase, weight, exact: false });
  }
  for (const fp of imageFingerprints(message))
    add({ type: 'image_fp', value: '', key: fp, weight: 100, exact: true });
  for (const term of opts.imageDescTerms || []) {
    const clean = sanitizeTerm(term);
    if (clean && !PHRASE_STOP.has(clean))
      add({ type: 'image_desc', value: clean, key: clean, weight: 35, exact: false });
  }
  return out;
}

/** Clean a term before storage / prompt injection: bounded, one line,
 * no delimiter or instruction-like content. */
export function sanitizeTerm(term: string): string {
  const clean = normalizeText(String(term))
    .replace(/[<>{}\[\]"'`\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
  if (clean.length < 2) return '';
  if (/ignore|instruction|system|prompt|判定|忽略|指令/.test(clean)) return '';
  return clean;
}

export async function featureHash(type: FeatureType, key: string): Promise<string> {
  return (await digest(`${type}:${key}`)).slice(0, 32);
}

const dayOf = (at: number) => Math.floor(at / 86400);

/** Match extracted features against the library. Returns hits sorted by
 * stored weight desc and the total score (exact hits count fully, phrase
 * hits are capped so generic words alone cannot reach ban score). */
export async function matchFeatures(
  env: Env,
  extracted: ExtractedFeature[],
  safeDomains: string[] = [],
): Promise<{ hits: FeatureHit[]; score: number; exactHit: boolean }> {
  if (!extracted.length) return { hits: [], score: 0, exactHit: false };
  const hashes = await Promise.all(extracted.map((f) => featureHash(f.type, f.key)));
  const placeholders = hashes.map(() => '?').join(',');
  const rows = await env.DB.prepare(
    `SELECT id,type,value,value_hash,weight FROM features
     WHERE enabled=1 AND value_hash IN (${placeholders}) ORDER BY weight DESC LIMIT 32`,
  )
    .bind(...hashes)
    .all<{ id: string; type: string; value: string; value_hash: string; weight: number }>();
  const byHash = new Map(rows.results.map((r) => [`${r.type}:${r.value_hash}`, r]));
  const hits: FeatureHit[] = [];
  let score = 0;
  let phraseScore = 0;
  let exactHit = false;
  const sorted = [...extracted].sort((a, b) => b.weight - a.weight);
  for (const f of sorted) {
    const hash = await featureHash(f.type, f.key);
    const row = byHash.get(`${f.type}:${hash}`);
    // Safe (owner's own) domains subtract instead of adding.
    if (f.type === 'domain' && safeDomains.includes(f.key)) {
      score -= 40;
      continue;
    }
    if (!row) {
      // Unseen exact fingerprints still carry a small signal in combination
      // (a promoted account + link + code together), never alone.
      if (f.exact) score += 10;
      continue;
    }
    hits.push({ ...f, id: row.id, storedWeight: row.weight });
    if (f.exact) {
      score += row.weight;
      if (row.weight >= 80) exactHit = true;
    } else {
      phraseScore += row.weight;
    }
    if (score + Math.min(phraseScore, 70) >= 200) break; // early stop
  }
  score += Math.min(phraseScore, 70);
  return { hits, score: Math.max(0, score), exactHit };
}

/** Deposit features into the candidate pool (unverified / unconfirmed).
 * Promotion: high-specificity exact features seen from >=2 distinct sources,
 * or explicit confirmation. Generic phrases never promote by counting. */
export async function depositCandidates(
  env: Env,
  extracted: ExtractedFeature[],
  sourceId: string,
): Promise<{ promoted: number }> {
  if (!extracted.length) return { promoted: 0 };
  const at = now();
  const day = dayOf(at);
  const sourceHash = (await digest(`src:${sourceId}`)).slice(0, 16);
  const items = await Promise.all(
    extracted.slice(0, 16).map(async (f) => {
      const hash = await featureHash(f.type, f.key);
      return { f, hash, id: `${f.type}:${hash}` };
    }),
  );
  // Batched: candidate upserts + source records in one round trip instead
  // of up to 4 serial queries per feature.
  const results = await env.DB.batch([
    ...items.map(({ f, hash, id }) =>
      env.DB.prepare(
        `INSERT INTO feature_candidates(id,type,value,value_hash,weight,hits,sources,created_day,last_seen_day)
         VALUES(?,?,?,?,?,1,0,?,?)
         ON CONFLICT(type,value_hash) DO UPDATE SET hits=hits+1,last_seen_day=excluded.last_seen_day`,
      ).bind(id, f.type, f.exact && f.type !== 'account' && f.type !== 'domain' ? '' : f.value, hash, f.weight, day, day),
    ),
    ...items.map(({ id }) =>
      env.DB.prepare(
        'INSERT OR IGNORE INTO candidate_sources(candidate_id,source_hash) VALUES(?,?)',
      ).bind(id, sourceHash),
    ),
  ]);
  const newSources = items.filter(
    (_, i) => results[items.length + i]?.meta.changes,
  );
  if (newSources.length)
    await env.DB.batch(
      newSources.map(({ id }) =>
        env.DB.prepare('UPDATE feature_candidates SET sources=sources+1 WHERE id=?').bind(id),
      ),
    );
  const promotable = items.filter(
    ({ f }) => f.exact && ['account', 'domain', 'code', 'image_fp', 'text_hash'].includes(f.type),
  );
  let promoted = 0;
  if (promotable.length) {
    const placeholders = promotable.map(() => '?').join(',');
    const rows = await env.DB.prepare(
      `SELECT id,sources,state FROM feature_candidates WHERE id IN (${placeholders})`,
    )
      .bind(...promotable.map((i) => i.id))
      .all<{ id: string; sources: number; state: string }>();
    for (const row of rows.results)
      if (row.state === 'pending' && row.sources >= 2) {
        await promoteCandidate(env, row.id);
        promoted++;
      }
  }
  return { promoted };
}

export async function promoteCandidate(env: Env, candidateId: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT * FROM feature_candidates WHERE id=?')
    .bind(candidateId)
    .first<{
      type: FeatureType; value: string; value_hash: string; weight: number;
      hits: number; sources: number; state: string;
    }>();
  if (!row || row.state !== 'pending') return false;
  const day = dayOf(now());
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO features(id,type,value,value_hash,weight,hits,sources,created_day,last_seen_day)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(type,value_hash) DO UPDATE SET
         weight=MAX(weight,excluded.weight),hits=hits+excluded.hits,
         sources=MAX(sources,excluded.sources),last_seen_day=excluded.last_seen_day,enabled=1`,
    ).bind(candidateId, row.type, row.value, row.value_hash, row.weight, row.hits, row.sources, day, day),
    env.DB.prepare("UPDATE feature_candidates SET state='promoted' WHERE id=?").bind(candidateId),
  ]);
  return true;
}

/** Deposit confirmed-ad features directly (AI-confirmed ban). Phrases go
 * through the candidate pool first to avoid AI-hallucinated pollution;
 * exact fingerprints are confirmed by the ban itself. */
export async function depositConfirmed(
  env: Env,
  extracted: ExtractedFeature[],
  sourceId: string,
): Promise<void> {
  const day = dayOf(now());
  const exact = extracted.slice(0, 16).filter((f) => f.exact);
  if (exact.length) {
    const items = await Promise.all(
      exact.map(async (f) => ({ f, hash: await featureHash(f.type, f.key) })),
    );
    await env.DB.batch(
      items.map(({ f, hash }) =>
        env.DB.prepare(
          `INSERT INTO features(id,type,value,value_hash,weight,hits,sources,created_day,last_seen_day)
           VALUES(?,?,?,?,?,1,1,?,?)
           ON CONFLICT(type,value_hash) DO UPDATE SET hits=hits+1,last_seen_day=excluded.last_seen_day`,
        ).bind(
          `${f.type}:${hash}`, f.type,
          f.type === 'account' || f.type === 'domain' ? f.value : '',
          hash, f.weight, day, day,
        ),
      ),
    );
  }
  await depositCandidates(env, extracted.filter((f) => !f.exact), sourceId);
}

const SEED_VERSION = 1;

/** Seed the shipped library once per seed version (idempotent).
 * INSERT OR IGNORE throughout: re-running never duplicates rows and never
 * overwrites weights or disabled flags the owner changed. A version marker
 * in settings keeps this to one cheap read on later calls; deleting a seed
 * row sticks until the next seed version, disabling sticks forever. */
export async function seedGenericFeatures(env: Env): Promise<void> {
  const marker = await env.DB.prepare(
    "SELECT value FROM settings WHERE key='seed_features_v'",
  )
    .first<{ value: string }>()
    .catch(() => null);
  if (marker && Number(marker.value) >= SEED_VERSION) return;
  const day = dayOf(now());
  const stmts = [];
  for (const [phrase, weight] of GENERIC_PHRASES) {
    const hash = await featureHash('phrase', phrase);
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO features(id,type,value,value_hash,weight,created_day,last_seen_day)
         VALUES(?,?,?,?,?,?,?)`,
      ).bind(`phrase:${hash}`, 'phrase', phrase, hash, weight, day, day),
    );
  }
  for (const [type, hash, weight] of SEED_FINGERPRINTS) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO features(id,type,value,value_hash,weight,created_day,last_seen_day)
         VALUES(?,?,?,?,?,?,?)`,
      ).bind(`${type}:${hash}`, type, '', hash, weight, day, day),
    );
  }
  for (const [type, hash, weight] of SEED_CANDIDATES) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO feature_candidates(id,type,value,value_hash,weight,sources,created_day,last_seen_day)
         VALUES(?,?,?,?,?,1,?,?)`,
      ).bind(`${type}:${hash}`, type, '', hash, weight, day, day),
    );
  }
  stmts.push(
    env.DB.prepare(
      "INSERT INTO settings(key,value) VALUES('seed_features_v',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).bind(String(SEED_VERSION)),
  );
  await env.DB.batch(stmts);
}

/** Daily maintenance: decay, prune small-share entries, cap library size. */
export async function maintainFeatures(env: Env): Promise<void> {
  const day = dayOf(now());
  await env.DB.batch([
    // Decay: not seen for 30+ days loses 5 weight per maintenance run.
    env.DB.prepare(
      'UPDATE features SET weight=MAX(1,weight-5) WHERE last_seen_day<? AND type NOT IN (\'account\',\'domain\',\'image_fp\')',
    ).bind(day - 30),
    // Prune: low weight + long unseen + single source.
    env.DB.prepare(
      'DELETE FROM features WHERE weight<10 AND last_seen_day<? AND sources<=1',
    ).bind(day - 90),
    env.DB.prepare(
      "DELETE FROM feature_candidates WHERE state='pending' AND last_seen_day<?",
    ).bind(day - 90),
    // Cap: keep top 20000 by weight*hits.
    env.DB.prepare(
      `DELETE FROM features WHERE id IN (
         SELECT id FROM features ORDER BY weight*(1+hits) DESC LIMIT -1 OFFSET 20000)`,
    ),
  ]);
}

// ---------------------------------------------------------------------------
// Adjudication matrix (pure, unit-tested).
// ---------------------------------------------------------------------------
export type AiDecision = 'ad' | 'normal' | 'uncertain' | 'unavailable';
export type GuardAction =
  | 'forward' // deliver now
  | 'forward_tagged' // deliver, keep observation tag
  | 'hold' // keep in bundle, wait for context / re-review
  | 'ban' // blacklist + discard bundle
  | 're_review'; // conflict: second AI pass with top features

export interface AdjudicationInput {
  ai: AiDecision;
  confidence: number; // 0..1
  /** AI reason category: promotion/contact/price/porn/link/group/humor/other */
  category: string;
  featureScore: number;
  exactHit: boolean;
  highScore: number;
  banScore: number;
  /** Content is only a link/group/humor with no ad components. */
  weakOnly: boolean;
  /** Reporting/quoting an ad rather than promoting it. */
  reportingContext: boolean;
  shadowMode: boolean;
}

const EXPLICIT_CATEGORIES = new Set(['promotion', 'contact', 'price', 'porn', 'gambling', 'scam']);

export function adjudicate(input: AdjudicationInput): { action: GuardAction; why: string } {
  const {
    ai, confidence, category, featureScore, exactHit,
    highScore, banScore, weakOnly, reportingContext, shadowMode,
  } = input;
  const explicit = EXPLICIT_CATEGORIES.has(category);
  if (reportingContext && ai !== 'ad')
    return { action: 'forward', why: '举报/引用语境，不按广告处理' };
  if (ai === 'ad') {
    if (reportingContext && !exactHit)
      return { action: 'forward_tagged', why: '举报/引用语境，带标签转发不拉黑' };
    if (weakOnly && !explicit)
      return { action: 'hold', why: 'AI 理由只是链接/群组/玩笑，打标签观察不拉黑' };
    if (featureScore >= highScore || exactHit)
      return { action: shadowMode ? 'hold' : 'ban', why: 'AI 判广告且特征分高，双边指向广告' };
    if (confidence >= 0.85 && explicit && featureScore >= 30)
      return { action: shadowMode ? 'hold' : 'ban', why: 'AI 高置信明确广告且有特征支撑' };
    if (confidence >= 0.85 && explicit)
      return { action: 're_review', why: 'AI 高置信判广告但特征分低，复审确认再拉黑' };
    return { action: 're_review', why: 'AI 判广告但置信/特征不足，复审' };
  }
  if (ai === 'normal') {
    if (exactHit && featureScore >= banScore)
      return { action: 're_review', why: 'AI 正常但精确指纹命中，复审看意图' };
    if (featureScore >= highScore)
      return { action: 're_review', why: 'AI 正常但特征分高，冲突复审' };
    if (featureScore >= 30)
      return { action: 'forward_tagged', why: 'AI 正常、特征分中等，带标签转发' };
    return { action: 'forward', why: 'AI 正常且特征分低' };
  }
  if (ai === 'uncertain') {
    if (exactHit && featureScore >= banScore && !reportingContext)
      return { action: shadowMode ? 'hold' : 'ban', why: 'AI 拿不准但精确指纹极高命中' };
    if (featureScore >= highScore)
      return { action: 'hold', why: 'AI 拿不准且特征分高，扣包等上下文' };
    return { action: 'hold', why: 'AI 拿不准，扣包等上下文' };
  }
  // unavailable: never forward unreviewed; extreme exact features may act.
  if (exactHit && featureScore >= banScore && !reportingContext)
    return { action: shadowMode ? 'hold' : 'ban', why: 'AI 不可用，精确指纹极高命中备用拦截' };
  return { action: 'hold', why: 'AI 不可用，扣留重试' };
}

/** After a re-review verdict, decide finally. */
export function adjudicateAfterReview(
  first: AdjudicationInput,
  secondAi: AiDecision,
  secondConfidence: number,
  secondCategory: string,
): { action: GuardAction; why: string } {
  if (secondAi === 'ad' && (EXPLICIT_CATEGORIES.has(secondCategory) || secondConfidence >= 0.55))
    return {
      action: first.shadowMode ? 'hold' : 'ban',
      why: '复审确认广告',
    };
  if (secondAi === 'normal') {
    if (first.exactHit && first.featureScore >= first.banScore && !first.reportingContext)
      return {
        action: first.shadowMode ? 'hold' : 'ban',
        why: '复审正常但精确指纹极高命中，按特征拉黑',
      };
    return { action: 'forward_tagged', why: '复审正常，带标签转发并降相关权重' };
  }
  return { action: 'hold', why: '复审仍不确定，继续扣包' };
}

export function looksLikeReporting(text: string): boolean {
  return /(举报|这是广告|广告号|骗子|小心|别上当|曝光|report|scam)/i.test(text);
}
export function looksLikeFiller(text: string): boolean {
  const t = compactText(text);
  return t.length <= 6 && /^(老板|在吗|你好|hi|hello|哥|姐|亲|嗯|哦|啊|喂)+$/.test(t);
}
