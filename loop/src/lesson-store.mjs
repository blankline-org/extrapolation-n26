// LessonStore: the Phase-1 self-learning memory, backed by REAL Postgres +
// pgvector (PGlite in-process here; identical SQL on Neon). Same interface as
// the lexical Memory (select / add / size / dump) so it is a drop-in, plus the
// production extras: scope, status, dedup-on-write (ADD/UPDATE/NOOP), and an
// outcome feedback hook. The table mirrors the future `Lesson` Prisma model
// 1:1 (see server-port/).

import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";

const DIM = 256; // local embedding size; on the server this is 1536 (or 512)

function tokenize(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w.length > 2);
}

// Deterministic, offline placeholder embedding (hashed bag-of-words, L2-normed).
// On the server this is swapped for the OpenAI embedding already wired in
// VectorMemoryService. The pgvector storage + query path is the real thing.
export function embedText(text, dim = DIM) {
  const v = new Float64Array(dim);
  for (const t of tokenize(text)) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < t.length; i++) {
      h ^= t.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    v[(h >>> 0) % dim] += 1;
  }
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  const out = new Array(dim);
  for (let i = 0; i < dim; i++) out[i] = v[i] / n;
  return out;
}

const toVec = (arr) => "[" + arr.join(",") + "]";
let _seq = 0;
const newId = () => `les_${Date.now().toString(36)}_${(_seq++).toString(36)}`;

export class LessonStore {
  constructor({ userId = "lab-user", scope = "workspace", dim = DIM, dedupDistance = 0.15, dataDir = null } = {}) {
    this.userId = userId;
    this.scope = scope;
    this.dim = dim;
    this.dedupDistance = dedupDistance;
    // Without a data directory PGlite is purely in-memory and the whole store
    // evaporates on exit — every run then starts with zero tactics, which makes
    // cross-problem transfer impossible to measure even in principle. That is
    // the one claim this lab exists to test, so persistence is not optional.
    this.dataDir = dataDir;
    this.db = null;
  }

  async init() {
    this.db = this.dataDir
      ? new PGlite(this.dataDir, { extensions: { vector } })
      : new PGlite({ extensions: { vector } });
    await this.db.exec("CREATE EXTENSION IF NOT EXISTS vector;");
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS lesson (
        id            text PRIMARY KEY,
        user_id       text NOT NULL,
        scope         text NOT NULL DEFAULT 'workspace',
        situation     text,
        strategy      text NOT NULL,
        why           text,
        tag           text,
        embedding     vector(${this.dim}),
        use_count     int  NOT NULL DEFAULT 1,
        success_count int  NOT NULL DEFAULT 0,
        failure_count int  NOT NULL DEFAULT 0,
        status        text NOT NULL DEFAULT 'active',
        created_at    timestamptz NOT NULL DEFAULT now()
      );`);
    // Exact search is plenty at per-user scale; the Neon migration adds an HNSW
    // index for when a scope grows large.
  }

  async size() {
    const r = await this.db.query("SELECT count(*)::int AS n FROM lesson WHERE status='active'");
    return r.rows[0].n;
  }

  // The production recall query: top-k by cosine distance, scoped + active.
  async select(task, k) {
    const emb = toVec(embedText(`${task.prompt} ${task.fnName}`, this.dim));
    const r = await this.db.query(
      `SELECT id, tag, situation, strategy, why
         FROM lesson
        WHERE status = 'active' AND user_id = $2
        ORDER BY embedding <=> $1
        LIMIT $3`,
      [emb, this.userId, k]
    );
    return r.rows.map((row) => ({
      id: row.id,
      tag: row.tag,
      situation: row.situation,
      strategy: row.strategy,
      why: row.why
    }));
  }

  // Write with a lightweight ADD / UPDATE / NOOP manager: merge near-duplicates
  // (same tag, or cosine distance under the threshold) instead of bloating.
  async add(newLessons) {
    let added = 0;
    let merged = 0;
    for (const nl of newLessons) {
      if (!nl || !nl.strategy) continue;
      const emb = toVec(embedText(`${nl.situation || ""} ${nl.strategy}`, this.dim));
      const near = await this.db.query(
        `SELECT id, tag, (embedding <=> $1) AS dist
           FROM lesson
          WHERE status = 'active' AND user_id = $2
          ORDER BY embedding <=> $1
          LIMIT 1`,
        [emb, this.userId]
      );
      const top = near.rows[0];
      const sameTag = nl.tag && top && top.tag === nl.tag;
      const close = top && Number(top.dist) <= this.dedupDistance;
      if (sameTag || close) {
        await this.db.query("UPDATE lesson SET use_count = use_count + 1 WHERE id = $1", [top.id]);
        merged++;
      } else {
        await this.db.query(
          `INSERT INTO lesson (id, user_id, scope, situation, strategy, why, tag, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [newId(), this.userId, this.scope, nl.situation || "", nl.strategy, nl.why || "", nl.tag || null, emb]
        );
        added++;
      }
    }
    return { added, merged };
  }

  // Feedback loop: a recalled lesson contributed to a graded outcome.
  async recordOutcome(lessonIds, success) {
    if (!lessonIds || !lessonIds.length) return;
    const col = success ? "success_count" : "failure_count";
    await this.db.query(`UPDATE lesson SET ${col} = ${col} + 1 WHERE id = ANY($1)`, [lessonIds]);
  }

  async dump() {
    // `situation` and `why` are selected because dump is what a human reads to
    // judge whether a tactic transfers. Without the situation you cannot tell a
    // rule scoped to one problem from one that applies anywhere, and that is
    // exactly the judgement the cross-problem experiment rests on. They were
    // always stored and always used by select(); only this view omitted them.
    const r = await this.db.query(
      "SELECT situation, strategy, why, tag, use_count, success_count, failure_count FROM lesson ORDER BY created_at"
    );
    return r.rows.map((x) => ({
      situation: x.situation,
      strategy: x.strategy,
      why: x.why,
      tag: x.tag,
      useCount: x.use_count,
      successCount: x.success_count,
      failureCount: x.failure_count
    }));
  }

  async close() {
    if (this.db) await this.db.close();
  }
}
