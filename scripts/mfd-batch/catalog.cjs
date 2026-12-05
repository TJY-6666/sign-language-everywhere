const { request } = require('playwright');
const fs = require('node:fs/promises');
const createHash = require('node:crypto').createHash;

const endpoint = 'https://api.bimsignbank.org/api/bims';
const site = 'https://bimsignbank.org';

function youtubeID(url) {
  const parsed = new URL(url);
  const id = parsed.hostname === 'youtu.be' ? parsed.pathname.slice(1)
    : ['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(parsed.hostname)
      ? parsed.searchParams.get('v') ?? parsed.pathname.match(/^\/embed\/([\w-]+)$/)?.[1] : null;
  return /^[\w-]{11}$/.test(id ?? '') ? id : null;
}

function catalogRow(row) {
  const english = row.Word?.trim() ?? '';
  const malay = row.Perkataan?.trim() ?? '';
  const group = row.category_group?.GroupCategory?.trim() ?? '';
  const parts = group.split('/').filter(Boolean).map(part =>
    encodeURIComponent(part.trim().toLowerCase().replace(/\s+/g, '-').replace(/[?<>.]/g, '')));
  const word = english || malay;
  const alphabet = word[0]?.toLowerCase() || 'a';
  const route = parts.length ? '/groups/' + parts.join('/') : '/alphabets/' + encodeURIComponent(alphabet);
  let id = null;
  if (row.Video) {
    try { id = youtubeID(row.Video); } catch { /* Keep malformed source links in the catalog. */ }
  }
  return {
    id: 'mfd-' + row.id,
    source_id: row.id,
    document_id: row.documentId,
    english, malay, group,
    url: site + route + '/' + encodeURIComponent(word),
    alternate_url: site + '/alphabets/' + encodeURIComponent(alphabet) + '/' + encodeURIComponent(word),
    video_url: row.Video ?? null,
    youtube_id: id,
    video_status: row.Video_Status ?? null,
  };
}

async function main(destination) {
  if (!destination) throw Error('Provide an output filename.');
  const context = await request.newContext({ extraHTTPHeaders: { Accept: 'application/json' } });
  try {
    const inventory = [];
    let total, pageCount;
    for (let page = 1; page <= (pageCount ?? 1); page += 1) {
      const query = new URLSearchParams({
        sort: 'id:asc', populate: 'category_group',
        'pagination[page]': page, 'pagination[pageSize]': 100,
      });
      let body;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const response = await context.get(endpoint + '?' + query, { timeout: 25000 });
          if (!response.ok()) throw Error('MFD HTTP ' + response.status() + ' on page ' + page);
          body = await response.json();
          break;
        } catch (error) {
          if (attempt === 3) throw error;
          await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        }
      }
      const pagination = body.meta.pagination;
      total ??= pagination.total;
      pageCount ??= pagination.pageCount;
      if (pagination.total !== total || pagination.pageCount !== pageCount || pagination.page !== page) {
        throw Error('MFD catalog changed during pagination');
      }
      inventory.push(...body.data.map(catalogRow));
    }
    if (!total || inventory.length !== total || new Set(inventory.map(row => row.id)).size !== total
        || inventory.some(row => !row.document_id || !Number.isInteger(row.source_id) || (!row.english && !row.malay))
        || inventory.some((row, index) => index && inventory[index - 1].source_id >= row.source_id)) {
      throw Error('Incomplete or inconsistent MFD catalog');
    }
    const payload = {
      source: endpoint, retrieved_at: new Date().toISOString(), entry_count: total,
      entries_sha256: createHash('sha256').update(JSON.stringify(inventory)).digest('hex'),
      entries: inventory,
    };
    await fs.writeFile(destination, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({
      entries: total,
      unique_youtube_ids: new Set(inventory.map(row => row.youtube_id).filter(Boolean)).size,
      missing_video_id: inventory.filter(row => !row.youtube_id).length,
      missing_published_metadata: inventory.filter(row => row.video_status !== 'Published').length,
    }));
  } finally {
    await context.dispose();
  }
}

main(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
