import { SVNError } from '../../errors/index.js';
import { LogPathsOptionsSchema } from '../../types/index.js';
import { decodeLogCursor, makePathsPage, pathsDigest, readLogEntries, requireResponseFits } from '../../utils/log-pagination.js';
import { toolResultBytes } from '../../utils/mcp-result.js';

/** Continue a single revision's changed paths without duplicating its log message. */
export async function handleLogPaths(args: unknown): Promise<unknown> {
  const options = LogPathsOptionsSchema.parse(args);
  const decoded = decodeLogCursor(options.cursor);
  if (decoded.mode !== 'paths') throw new SVNError('Use svn_log for a history cursor', 1);
  const cursor = decoded;
  const snapshot = {
    ...cursor,
    targets: [cursor.repositoryTarget],
    query: { ...cursor.query, useMergeHistory: false, stopOnCopy: false },
  };
  const read = await readLogEntries(snapshot, cursor.revision, cursor.revision, 1, options, true);
  const entry = read.entries[0];
  const paths = entry?.paths ?? [];
  if (!entry || entry.revision !== cursor.revision || pathsDigest(paths) !== cursor.digest || cursor.offset >= paths.length) {
    throw new SVNError('Changed paths no longer match cursor; restart the fixed range query', 1);
  }
  let count = Math.min(options.limit, paths.length - cursor.offset);
  function response(): Record<string, unknown> {
    return {
      success: true,
      revision: cursor.revision,
      paths: paths.slice(cursor.offset, cursor.offset + count),
      ...makePathsPage(cursor, entry, cursor.offset, count),
      maxBytes: options.maxBytes,
      ...(read.stderr ? { stderr: read.stderr } : {}),
    };
  }
  while (count > 1 && toolResultBytes(response()) > options.maxBytes) count = Math.floor(count / 2);
  const result = response();
  requireResponseFits(result, options.maxBytes);
  return result;
}
