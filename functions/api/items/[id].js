import { ensureSchema, forgetFiles, handle, HttpError, json, publicItem, readJson, requireAdmin } from '../../_lib.js';
import { checkKey } from '../files/_keys.js';

async function load(env, id) {
  const row = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'That item no longer exists.');
  return row;
}

// PATCH /api/items/:id  (admin) -> edit title, artist, description, show/hide,
// {fileKey} to swap the file underneath (same title, cover, plays and likes), or {coverKey} for a new cover
export const onRequestPatch = handle(async ({ request, env, params }) => {
  await requireAdmin(request, env);
  await ensureSchema(env);
  const row = await load(env, params.id);
  const body = await readJson(request);
  if (body.coverKey !== undefined) {
    const key = checkKey(body.coverKey);
    if (!['track', 'video'].includes(row.type)) throw new HttpError(400, 'Only songs and videos have covers.');
    if (!key.startsWith(row.type + '/') || !key.split('/')[2].startsWith('cover-')) throw new HttpError(400, 'That is not a cover for this item.');
    const head = await env.MEDIA.head(key);
    if (!head) throw new HttpError(400, 'The new cover did not finish uploading. Try again.');
    if (!/^image\//.test(head.httpMetadata?.contentType || '')) throw new HttpError(400, 'A cover has to be an image.');
    const oldCover = row.cover_key;
    await env.DB.prepare('UPDATE items SET cover_key = ? WHERE id = ?').bind(key, params.id).run();
    // the old cover isn't used by anything now: free the space
    if (oldCover && oldCover !== key && oldCover !== row.file_key){ await env.MEDIA.delete(oldCover); await forgetFiles(env, [oldCover]); }
  }
  if (body.fileKey !== undefined) {
    const key = checkKey(body.fileKey);
    if (!key.startsWith(row.type + '/')) throw new HttpError(400, 'That file is the wrong kind for this item.');
    const oldKey = row.file_key;
    if (key === oldKey) throw new HttpError(400, 'That is already the file.');
    const head = await env.MEDIA.head(key);
    if (!head) throw new HttpError(400, 'The new file did not finish uploading. Try again.');
    await env.DB.prepare('UPDATE items SET file_key = ?, file_type = ?, file_size = ? WHERE id = ?')
      .bind(key, head.httpMetadata?.contentType || null, head.size, params.id).run();
    // the old file is no longer used by anything: free the space
    await env.MEDIA.delete(oldKey); await forgetFiles(env, [oldKey]);
  }
  const fields = [], args = [];
  for (const k of ['title', 'artist', 'description']) {
    if (typeof body[k] === 'string') { fields.push(`${k} = ?`); args.push(body[k].slice(0, k === 'description' ? 2000 : 200)); }
  }
  if (typeof body.published === 'boolean') { fields.push('published = ?'); args.push(body.published ? 1 : 0); }
  if (fields.length) await env.DB.prepare(`UPDATE items SET ${fields.join(', ')} WHERE id = ?`).bind(...args, params.id).run();
  return json({ item: publicItem(await load(env, params.id)) });
});

// DELETE /api/items/:id  (admin) -> removes the files from storage and the row
export const onRequestDelete = handle(async ({ request, env, params }) => {
  await requireAdmin(request, env);
  await ensureSchema(env);
  const row = await load(env, params.id);
  const keys = [row.file_key, row.cover_key].filter(Boolean);
  if (keys.length) { await env.MEDIA.delete(keys); await forgetFiles(env, keys); }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM items WHERE id = ?').bind(params.id),
    env.DB.prepare('DELETE FROM views WHERE item_id = ?').bind(params.id),
    env.DB.prepare('DELETE FROM likes WHERE item_id = ?').bind(params.id),
  ]);
  return json({ deleted: params.id });
});
