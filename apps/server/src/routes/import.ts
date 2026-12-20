import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import fetch from 'node-fetch';
import type { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { env } from '../config/env';
import { pool } from '../config/database';
import { scrapeRecipePage, ScrapeError } from './scrape';
import { upsertRecipeIngredients, upsertRecipeSteps, setTags } from './recipes';
import { uploadBuffer } from '../services/s3';
import { isSafePhotoUrl } from '../utils/media';

const router = Router();

const MAX_ITEMS = 25;
const HF_RECIPE_ID = /([0-9a-f]{24})(?:[/?#]|$)/i;

function tokenMatches(provided: string): boolean {
  if (!env.IMPORT_TOKEN) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(env.IMPORT_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

function requireImportToken(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  const provided = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (!provided || !tokenMatches(provided)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

function parseHelloFreshUrl(raw: unknown): { url: string; recipeId: string | null } | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    const hostOk = u.protocol === 'https:' && (u.hostname === 'hellofresh.com' || u.hostname.endsWith('.hellofresh.com'));
    if (!hostOk || !u.pathname.startsWith('/recipes/')) return null;
    u.search = '';
    u.hash = '';
    const m = u.pathname.match(HF_RECIPE_ID);
    return { url: u.toString(), recipeId: m ? m[1].toLowerCase() : null };
  } catch {
    return null;
  }
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

async function findExisting(userId: number, name: string | null, recipeId: string | null): Promise<number | null> {
  if (recipeId) {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT id FROM recipes WHERE user_id = ? AND source LIKE ? LIMIT 1', [userId, `%${recipeId}%`]);
    if (rows.length) return rows[0].id as number;
  }
  if (name) {
    const target = normalizeName(name);
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT id, name FROM recipes WHERE user_id = ? AND type = ?', [userId, 'food']);
    const hit = rows.find(r => normalizeName(String(r.name)) === target);
    if (hit) return hit.id as number;
  }
  return null;
}

async function saveRecipe(userId: number, r: any, sourceUrl: string): Promise<number> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.query(
      `INSERT INTO recipes (user_id, type, name, description, source, prep_time, cook_time, servings,
        calories, carbs_g, protein_g, fat_g, fiber_g, sodium_mg)
       VALUES (?, 'food', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, r.name, r.description ?? null, sourceUrl, r.prep_time ?? null, r.cook_time ?? null, r.servings ?? null,
       r.calories ?? null, r.carbs_g ?? null, r.protein_g ?? null, r.fat_g ?? null, r.fiber_g ?? null, r.sodium_mg ?? null]
    );
    const id = (result as ResultSetHeader).insertId;
    if (r.ingredients?.length) await upsertRecipeIngredients(conn, id, r.ingredients);
    if (r.steps?.length) await upsertRecipeSteps(conn, id, r.steps);
    if (r.suggested_tags?.length) await setTags(conn, id, r.suggested_tags);
    await conn.commit();
    return id;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function attachPhoto(recipeId: number, photoUrl: unknown): Promise<void> {
  if (typeof photoUrl !== 'string' || !isSafePhotoUrl(photoUrl)) return;
  const resp = await fetch(photoUrl);
  const type = resp.headers.get('content-type') || '';
  if (!resp.ok || !type.startsWith('image/')) return;
  const key = `recipes/${recipeId}/${Date.now()}`;
  await uploadBuffer(key, Buffer.from(await resp.arrayBuffer()), type);
  await pool.query('UPDATE recipes SET photo_key = ? WHERE id = ?', [key, recipeId]);
}

type ItemResult = {
  name: string | null;
  url: string | null;
  status: 'exists' | 'added' | 'needs_url' | 'error';
  recipe_id?: number;
  error?: string;
};

// POST /api/import/recipes  { recipes: [{ name?: string, url?: string }] }
// Skips recipes already in Pulse (by HelloFresh recipe id in `source`, else by name); scrapes and saves the rest.
router.post('/recipes', requireImportToken, async (req: Request, res: Response) => {
  const items = Array.isArray(req.body?.recipes) ? req.body.recipes : null;
  if (!items || items.length === 0 || items.length > MAX_ITEMS) {
    res.status(400).json({ error: `recipes must be an array of 1-${MAX_ITEMS} items` });
    return;
  }
  const userId = env.IMPORT_USER_ID;
  const results: ItemResult[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 255) : null;
    const parsed = parseHelloFreshUrl(item?.url);
    const result: ItemResult = { name, url: parsed?.url ?? null, status: 'error' };
    results.push(result);
    try {
      const dedupeKey = parsed?.recipeId ?? (name ? normalizeName(name) : '');
      if (dedupeKey && seen.has(dedupeKey)) { result.status = 'exists'; continue; }
      if (dedupeKey) seen.add(dedupeKey);

      const existingId = await findExisting(userId, name, parsed?.recipeId ?? null);
      if (existingId) { result.status = 'exists'; result.recipe_id = existingId; continue; }
      if (!parsed) { result.status = 'needs_url'; continue; }

      const recipe = await scrapeRecipePage(parsed.url, 'food');
      if (!recipe?.name) throw new ScrapeError('No recipe name found on page');
      // The page's own title may differ from the order card; check once more before inserting.
      const dupe = await findExisting(userId, recipe.name, null);
      if (dupe) { result.status = 'exists'; result.recipe_id = dupe; continue; }

      const id = await saveRecipe(userId, recipe, parsed.url);
      try { await attachPhoto(id, recipe.photo_url); } catch (err) { console.error('[import] photo failed:', err); }
      result.status = 'added';
      result.recipe_id = id;
    } catch (err) {
      console.error('[import] failed:', err);
      result.status = 'error';
      result.error = err instanceof ScrapeError ? err.message : 'Import failed';
    }
  }

  const count = (s: ItemResult['status']) => results.filter(r => r.status === s).length;
  res.json({
    summary: { added: count('added'), exists: count('exists'), needs_url: count('needs_url'), error: count('error') },
    results,
  });
});

export default router;
