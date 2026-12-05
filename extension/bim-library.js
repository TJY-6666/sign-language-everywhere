(() => {
  const idPattern = /^[a-z0-9][a-z0-9-]{0,79}$/;
  const shaPattern = /^[a-f0-9]{64}$/;

  function normalize(text) {
    return typeof text === 'string' && text.length <= 4000
      ? text.normalize('NFKC').toLowerCase().trim().replace(/^[.!?,:;"“”\s]+|[.!?,:;"“”\s]+$/gu, '').replace(/\s+/gu, ' ')
      : '';
  }

  function validateIndex(value) {
    if (value?.version !== 1 || value.language !== 'BIM' || !Array.isArray(value.entries) || value.entries.length > 10000) {
      throw new Error('BIM 动作索引的格式有误。');
    }
    const ids = new Map(), aliases = new Map();
    for (const item of value.entries) {
      if (!idPattern.test(item?.id ?? '') || !shaPattern.test(item.sha256 ?? '') || ids.has(item.id)
          || !normalize(item.label) || item.label.length > 120 || !Array.isArray(item.aliases)
          || !item.aliases.length || item.aliases.length > 20) throw new Error('BIM 动作索引包含无效词条。');
      ids.set(item.id, item);
      for (const alias of item.aliases) {
        const key = normalize(alias);
        if (!key || aliases.has(key) || alias.length > 160) throw new Error('BIM 动作索引包含重复或无效的字幕匹配。');
        aliases.set(key, item);
      }
    }
    return { ids, aliases };
  }

  async function readAsset(path, max, cache, signal) {
    const origin = globalThis.CompanionBimOrigin;
    if (!origin) throw new Error('BIM 动作库地址尚未配置。');
    const timeout = AbortSignal.timeout(12000);
    const response = await fetch(origin + path, {
      credentials: 'omit', redirect: 'error', cache, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
      throw new Error('云端 BIM 动作库暂时无法读取。');
    }
    const data = await response.arrayBuffer();
    if (data.byteLength > max) throw new Error('BIM 动作文件超过大小上限。');
    return data;
  }

  let indexPromise;
  function index(refresh = false) {
    if (refresh || !indexPromise) {
      const pending = readAsset('/index.json', 4 * 1024 * 1024, 'no-cache').then(data => {
        const value = JSON.parse(new TextDecoder().decode(data));
        return { value, ...validateIndex(value) };
      });
      indexPromise = pending;
      void pending.catch(() => { if (indexPromise === pending) indexPromise = undefined; });
    }
    return indexPromise;
  }

  async function clip(id, { signal, reload = false } = {}) {
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('无效的 BIM 动作编号。');
    const item = (await index()).ids.get(id);
    if (!item) return null;
    const data = await readAsset('/clips/' + item.sha256 + '.json', 2 * 1024 * 1024, reload ? 'reload' : 'default', signal);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== item.sha256) {
      throw new Error('BIM 动作文件与索引版本不符。');
    }
    const motion = JSON.parse(new TextDecoder().decode(data));
    if (motion.format !== 'landmarks-v1' || motion.fps !== 20) throw new Error('BIM 动作格式有误。');
    return motion;
  }

  globalThis.CompanionBimLibrary = { normalize, validateIndex, index, clip };
})();
