// Share only planner fields. Each id (and each diary date) has an independent common ancestor.
window.QuokkaMerge = (() => {
  const lists = ['folders', 'quests', 'heroNotes', 'quokkaQnaList', 'projects', 'countdowns', 'timelineItems'];
  const names = { folders: '폴더', quests: '할 일', dayNotes: '날짜별 메모', dailyDiaries: '일기',
    heroNotes: '메모', quokkaQnaList: '문답', encryptedSecretVault: '비밀 보관함', projects: '프로젝트',
    countdowns: '디데이', timelineItems: '타임라인' };
  const keyOf = (...path) => JSON.stringify(path);
  const dictionary = () => Object.create(null);

  function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
      .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    return JSON.stringify(value);
  }

  function records(payload) {
    const map = new Map();
    function list(path, items) {
      const seen = new Set();
      for (const item of items || []) {
        const id = item?.id;
        if ((typeof id !== 'string' && typeof id !== 'number') || seen.has(id)) {
          map.set(keyOf(...path), items); // Preserve legacy lists without stable item ids as a unit.
          return;
        }
        seen.add(id);
      }
      for (const item of items || []) map.set(keyOf(...path, item.id), item);
    }
    for (const field of lists) list([field], payload[field]);
    for (const [date, notes] of Object.entries(payload.dayNotes || {})) list(['dayNotes', date], notes);
    for (const [date, text] of Object.entries(payload.dailyDiaries || {})) map.set(keyOf('dailyDiaries', date), text);
    if (payload.encryptedSecretVault != null) map.set(keyOf('encryptedSecretVault'), payload.encryptedSecretVault);
    return map;
  }

  function assemble(map) {
    const data = { dayNotes: dictionary(), dailyDiaries: dictionary(), encryptedSecretVault: null };
    for (const field of lists) data[field] = [];
    for (const [key, value] of map) {
      const [field, id, noteId] = JSON.parse(key);
      if (field === 'dailyDiaries') data.dailyDiaries[id] = value;
      else if (field === 'dayNotes') {
        if (noteId === undefined) data.dayNotes[id] = value.slice();
        else (data.dayNotes[id] ||= []).push(value);
      } else if (field === 'encryptedSecretVault') data[field] = value;
      else if (id === undefined) data[field] = value.slice();
      else data[field].push(value);
    }
    return data;
  }

  const hash = value => QuokkaTools.sha256(canonical(value));
  function index(payload) {
    return Object.fromEntries(Array.from(records(payload), ([key, item]) => [key, hash(item)]));
  }
  function listGroup(key) {
    const path = JSON.parse(key);
    return lists.includes(path[0]) && path.length === 1 || path[0] === 'dayNotes' && path.length === 2;
  }
  function itemValue(payload, map, key) {
    if (!listGroup(key)) return map.get(key);
    const [field, date] = JSON.parse(key);
    const list = field === 'dayNotes' ? payload.dayNotes[date] : payload[field];
    return list?.length ? list : undefined;
  }
  // Insert incoming-only items near their neighbors (notes can be newest-first).
  function orderedKeys(left, right) {
    const before = new Map();
    let added = [];
    for (const key of right.keys()) {
      if (!left.has(key)) added.push(key);
      else if (added.length) { before.set(key, added); added = []; }
    }
    const keys = [];
    for (const key of left.keys()) {
      for (const incoming of before.get(key) || []) keys.push(incoming);
      keys.push(key);
    }
    return keys.concat(added);
  }
  function merge(ancestor, local, incoming) {
    const left = records(local), right = records(incoming), result = new Map(), conflicts = [];
    const ambiguousGroups = new Set();
    // If either side has a legacy unkeyed list, compare the whole list on both sides.
    for (const key of new Set([...left.keys(), ...right.keys(), ...Object.keys(ancestor || {})])) {
      if (!listGroup(key)) continue;
      const [field, date] = JSON.parse(key);
      const prefix = key.slice(0, -1) + ',';
      if (Object.keys(ancestor || {}).some(k => k.startsWith(prefix))) ambiguousGroups.add(key);
      for (const [map, payload] of [[left, local], [right, incoming]]) {
        for (const child of map.keys()) if (child.startsWith(prefix)) map.delete(child);
        const value = field === 'dayNotes' ? payload.dayNotes?.[date] : payload[field];
        if (value?.length) map.set(key, value);
      }
    }
    for (const key of orderedKeys(left, right)) {
      const a = left.get(key), b = right.get(key);
      const ah = a === undefined ? undefined : hash(a), bh = b === undefined ? undefined : hash(b);
      let value = a;
      if (ah !== bh) {
        if (ambiguousGroups.has(key)) conflicts.push({ key, incoming: b });
        else if (ancestor && ancestor[key] === ah) value = b;
        else if (!ancestor || ancestor[key] !== bh) conflicts.push({ key, incoming: b });
      }
      if (value !== undefined) result.set(key, value);
    }
    return { payload: assemble(result), conflicts };
  }
  function choose(payload, conflict, incoming) {
    if (!incoming) return payload;
    if (listGroup(conflict.key)) {
      const [field, date] = JSON.parse(conflict.key);
      if (field !== 'dayNotes') return { ...payload, [field]: conflict.incoming || [] };
      const days = Object.fromEntries(Object.entries(payload.dayNotes).filter(([d]) => d !== date));
      if (conflict.incoming !== undefined) Object.defineProperty(days, date, { value: conflict.incoming, enumerable: true });
      return { ...payload, dayNotes: days };
    }
    const map = records(payload);
    if (conflict.incoming === undefined) map.delete(conflict.key);
    else map.set(conflict.key, conflict.incoming);
    return assemble(map);
  }
  return { records, hash, index, merge, choose, itemValue, names };
})();
