import type { ShareResource } from '../../lib/images/share-plan.js';
import type { SharingWriter } from '../../lib/images/share-journal.js';

export function sharingMemory(resources: ShareResource[], failAfter?: number) {
  const state = new Map(resources.map((r) => [`${r.kind}:${r.id}`, structuredClone(r)]));
  const writes: string[] = [];
  let writeCount = 0;
  const current = (r: Pick<ShareResource, 'kind' | 'id'>) => {
    const value = state.get(`${r.kind}:${r.id}`);
    if (!value) throw new Error('missing fixture resource');
    return value;
  };
  const didWrite = (operation: string) => {
    writes.push(operation);
    if (++writeCount === failAfter) throw new Error(`crash after ${operation}`);
  };
  const writer: SharingWriter = {
    async read(r) { return structuredClone(current(r)); },
    async checkWrite() {},
    async putTags(r, tags) { Object.assign(current(r).tags, tags); didWrite(`tags:${r.id}`); },
    async deleteTags(r, keys) { for (const key of keys) delete current(r).tags[key]; didWrite(`delete-tags:${r.id}`); },
    async add(r, ids) { current(r).grants = [...new Set([...current(r).grants, ...ids])].sort(); didWrite(`add:${r.id}`); },
    async remove(r, ids) { current(r).grants = current(r).grants.filter((id) => !ids.includes(id)); didWrite(`remove:${r.id}`); },
  };
  return { writer, writes, resources: () => [...state.values()].map((r) => structuredClone(r)) };
}
