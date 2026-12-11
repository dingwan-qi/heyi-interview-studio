import { getRepositoryCorpus } from './repository-store.mjs';
import { selectRepositoryMaterials } from './repository-context.mjs';

function tool(name, description, properties, required) {
  return { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

export const repositoryTools = [
  tool('search_repo', 'Search the attached repository snapshots for relevant file paths.',
    { query: { type: 'string' } }, ['query']),
  tool('read_file', 'Read up to 3000 characters from a file in the specified attached repository. Offset is a zero-based character index.',
    { repository: { type: 'string' }, path: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, ['repository', 'path']),
];

export function runRepositoryTool(call, session, materials, reads) {
  let args;
  try { args = JSON.parse(call.arguments); } catch { return { error: 'Invalid JSON arguments' }; }
  if (!args || typeof args !== 'object') return { error: 'Expected an object' };
  const refs = session.repositories;
  if (call.name === 'search_repo') {
    if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 300) return { error: 'Provide a short search query' };
    const ranked = selectRepositoryMaterials(refs.map(r => getRepositoryCorpus(r.id)),
      { topic: { prompt: args.query }, messages: [] });
    return { candidates: ranked.slice(0, 8).map(f => ({ repository: f.repository, path: f.name })) };
  }
  if (call.name !== 'read_file') return { error: 'Unknown tool' };
  const ref = refs.find(r => r.repository === args.repository);
  const file = ref && getRepositoryCorpus(ref.id).entries.find(f => f.name === args.path);
  if (!file) return { error: 'File is outside the attached catalog or unavailable' };
  const offset = args.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= file.text.length) return { error: 'Offset outside file', length: file.text.length };
  const text = file.text.slice(offset, offset + 3000);
  const source = ref.repository + '/' + file.name;
  materials.push({ source, text });
  reads.push({ repository: ref.repository, revision: ref.revision, name: file.name });
  return { source, text, offset, length: file.text.length };
}
