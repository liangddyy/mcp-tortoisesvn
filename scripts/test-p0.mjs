import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const build = resolve(process.argv[2] ?? 'tmp/p0-build');
const fixture = mkdtempSync(join(tmpdir(), 'svn-mcp-p0-'));
process.env.TSVN_MCP_LOG_DIR = join(fixture, 'logs');
const { handleLog } = await import(pathToFileURL(join(build, 'tools/svn/svn-log.js')));
const { handleLogPaths } = await import(pathToFileURL(join(build, 'tools/svn/svn-log-paths.js')));
const { parseLogXml, parseStatusResultXml } = await import(pathToFileURL(join(build, 'utils/svn-xml.js')));
const { toolResultBytes, formatToolResult } = await import(pathToFileURL(join(build, 'utils/mcp-result.js')));
assert.equal(formatToolResult(undefined).content[0].text, '{"success": true}');
assert.equal(formatToolResult(null).content[0].text, 'null');
const { requireResponseFits } = await import(pathToFileURL(join(build, 'utils/log-pagination.js')));
let checks = 0;
function verified(name) {
  checks += 1;
  console.log(`PASS ${checks}: ${name}`);
}
function run(command, args, cwd = fixture) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `${command} failed: ${result.stderr}`);
  return result.stdout;
}
const svn = process.platform === 'win32' ? 'svn.exe' : 'svn';
const svnadmin = process.platform === 'win32' ? 'svnadmin.exe' : 'svnadmin';
const repository = join(fixture, 'repository');
const wc = join(fixture, 'wc');
run(svnadmin, ['create', repository]);
const url = pathToFileURL(repository).href;
run(svn, ['mkdir', `${url}/target`, `${url}/other`, '-m', 'fixture directories']);
run(svn, ['checkout', url, wc]);
writeFileSync(join(wc, 'target', 'base.txt'), 'base');
writeFileSync(join(wc, 'other', 'base.txt'), 'base');
run(svn, ['add', 'target/base.txt', 'other/base.txt'], wc);
run(svn, ['commit', '-m', 'fixture files'], wc);
for (let index = 0; index < 44; index += 1) {
  const target = index % 7 === 0 ? 'other' : 'target';
  writeFileSync(join(wc, target, 'base.txt'), `revision ${index} 中文`);
  run(svn, ['commit', '-m', `fixture ${index} 中文 & < >`], wc);
}
const beforePaths = 46;
for (let index = 0; index < 371; index += 1) {
  writeFileSync(join(wc, 'target', `path-${index}.txt`), `path ${index}`);
}
run(svn, ['add', '--force', 'target'], wc);
run(svn, ['copy', 'target/base.txt', 'target/copied.txt'], wc);
run(svn, ['commit', '-m', '372 changed paths including copy'], wc);
const pathsRevision = 47;
const targetUrl = `${url}/target`;
const range = (start, end) => ({ start: { type: 'number', value: start }, end: { type: 'number', value: end } });
const expected = parseLogXml(run(svn, ['log', '--xml', '-r', `${pathsRevision}:0`, targetUrl]));
assert.ok(expected.length > 30);
assert.ok(expected.some((entry, index) => index > 0 && expected[index - 1].revision - entry.revision > 1));
verified('fixture has >30 revisions and real revision gaps');

async function collect(options) {
  const entries = [];
  const pages = [];
  let page = await handleLog(options);
  for (let iteration = 0; ; iteration += 1) {
    assert.ok(iteration < 1000, 'cursor must progress');
    assert.equal(toolResultBytes(page), Buffer.byteLength(JSON.stringify(formatToolResult(page)), 'utf8'));
    assert.ok(toolResultBytes(page) <= page.maxBytes);
    assert.equal(page.returnedCount, page.entries.length);
    assert.equal(page.rangeExhausted, !page.hasMore);
    if (page.hasMore) assert.equal(page.complete, false);
    pages.push(page);
    entries.push(...page.entries);
    if (!page.hasMore) break;
    assert.ok(page.entries.length > 0);
    page = await handleLog({ cursor: page.nextCursor, limit: options.limit, maxBytes: options.maxBytes });
  }
  assert.equal(new Set(entries.map((entry) => entry.revision)).size, entries.length);
  return { entries, pages };
}
const descending = await collect({ paths: targetUrl });
assert.equal(descending.pages[0].returnedCount, 30);
assert.equal(descending.pages[0].pageComplete, true);
assert.equal(descending.pages.at(-1).complete, true);
assert.deepEqual(descending.entries, expected);
assert.equal('stdout' in descending.pages[0], false);
verified('default 30-entry descending pagination merges without loss or duplicates, no raw by default');
const ascending = await collect({ paths: targetUrl, revisionRange: range(0, pathsRevision), limit: 7 });
assert.deepEqual(ascending.entries, [...expected].reverse());
assert.equal(ascending.pages.at(-1).complete, true);
verified('SVN 1.8 ascending ranges are actually supported, including gaps');
const empty = await handleLog({ paths: targetUrl, revisionRange: range(3, 3) });
assert.equal(empty.returnedCount, 0);
assert.equal(empty.complete, true);
assert.equal(empty.nextCursor, null);
verified('empty range uses SVN evidence, not revision-number distance');

const first = descending.pages[0];
await assert.rejects(handleLog({ cursor: `${first.nextCursor.slice(0, -10)}xxxxxxxxxx` }), /Invalid log cursor/);
await assert.rejects(handleLog({ cursor: first.nextCursor, paths: `${url}/other` }), /does not match/);
await assert.rejects(handleLog({ cursor: first.nextCursor, revisionRange: range(0, 2) }), /does not match/);
await assert.rejects(handleLog({ cursor: first.nextCursor, verbose: true }), /does not match/);
await assert.rejects(handleLogPaths({ cursor: first.nextCursor }), /Use svn_log/);
await assert.rejects(handleLog({ cursor: 'not-a-cursor' }), /Invalid log cursor/);
await assert.rejects(handleLog({ paths: targetUrl, limit: 1001 }));
await assert.rejects(handleLog({ paths: targetUrl, maxBytes: 4095 }));
verified('tampered/invalid/mismatched/wrong-tool cursors and parameter bounds fail explicitly');

const byteBound = await collect({ paths: targetUrl, limit: 1000, maxBytes: 4096 });
assert.deepEqual(byteBound.entries, expected);
assert.ok(byteBound.pages[0].returnedCount < expected.length);
assert.ok(byteBound.pages.length > 1);
verified('4096-byte pages budget the entire MCP content envelope and remain resumable');
const rawBound = await collect({ paths: targetUrl, includeRaw: true, maxBytes: 4096 });
assert.deepEqual(rawBound.entries, expected);
for (const page of rawBound.pages) assert.deepEqual(parseLogXml(page.stdout), page.entries);
verified('multi-entry raw responses also shrink to the full-envelope byte budget without silent truncation');

const verbose = await handleLog({ paths: targetUrl, revisionRange: range(pathsRevision, pathsRevision), verbose: true, pathLimit: 7, maxBytes: 4096 });
const fullPaths = parseLogXml(run(svn, ['log', '--xml', '-v', '-r', String(pathsRevision), targetUrl]))[0].paths;
assert.equal(fullPaths.length, 372);
assert.equal(verbose.rangeExhausted, true);
assert.equal(verbose.pageComplete, false);
assert.equal(verbose.complete, false);
assert.equal(verbose.detailsDeferred, true);
const gatheredPaths = [...verbose.entries[0].paths];
let pathCursor = verbose.entries[0].pathsPage.nextCursor;
await assert.rejects(handleLog({ cursor: pathCursor }), /Use svn_log_paths/);
await assert.rejects(handleLogPaths({ cursor: pathCursor, paths: `${url}/other` }));
while (pathCursor) {
  const page = await handleLogPaths({ cursor: pathCursor, limit: 1000, maxBytes: 4096 });
  assert.ok(toolResultBytes(page) <= 4096);
  assert.equal(page.offset, gatheredPaths.length);
  assert.ok(page.returnedCount > 0);
  assert.equal('message' in page, false);
  assert.equal(page.complete, !page.hasMore);
  gatheredPaths.push(...page.paths);
  pathCursor = page.nextCursor;
}
assert.deepEqual(gatheredPaths, fullPaths);
assert.equal(new Set(gatheredPaths.map((item) => item.path)).size, 372);
assert.ok(gatheredPaths.some((item) => item.copyFromPath && item.copyFromRevision !== undefined && item.kind));
verified('372 changed paths resume without loss/duplicates, preserving copy metadata and kind');

const deferred = await collect({ paths: targetUrl, verbose: true, pathLimit: 1, limit: 1 });
assert.equal(deferred.pages.at(-1).rangeExhausted, true);
assert.equal(deferred.pages.at(-1).complete, false);
assert.equal(deferred.pages.at(-1).detailsDeferred, true);
verified('deferred details are carried across history pages, never falsely marked complete');

const raw = await handleLog({ paths: targetUrl, limit: 1, includeRaw: true, maxBytes: 1048576 });
assert.equal(parseLogXml(raw.stdout).length, 1);
assert.equal(raw.entries.length, 1);
assert.ok(toolResultBytes(raw) <= raw.maxBytes);
const rawAlias = await handleLog({ paths: targetUrl, limit: 1, xml: true, incremental: true, maxBytes: 1048576 });
assert.equal(parseLogXml(rawAlias.stdout)[0].revision, pathsRevision);
await assert.rejects(handleLog({ paths: targetUrl, verbose: true, limit: 1, includeRaw: true, maxBytes: 4096 }), /SVN_LOG_ITEM_TOO_LARGE/);
verified('raw/xml aliases remain opt-in, exclude lookahead, and fail explicitly if raw exceeds budget');

writeFileSync(join(fixture, 'message.txt'), '超大日志消息'.repeat(20000));
writeFileSync(join(wc, 'target', 'base.txt'), 'large message commit');
run(svn, ['commit', '--encoding', 'UTF-8', '-F', join(fixture, 'message.txt')], wc);
const afterHead = 48;
const fixedContinuation = await handleLog({ cursor: first.nextCursor });
assert.equal(fixedContinuation.range.start, pathsRevision);
assert.ok(fixedContinuation.entries.every((entry) => entry.revision <= pathsRevision));
await assert.rejects(handleLog({ paths: targetUrl, revisionRange: range(afterHead, afterHead), maxBytes: 4096 }), /SVN_LOG_ITEM_TOO_LARGE/);
const large = await handleLog({ paths: targetUrl, revisionRange: range(afterHead, afterHead), maxBytes: 1048576 });
assert.equal(large.complete, true);
assert.equal(large.entries[0].message, readFileSync(join(fixture, 'message.txt'), 'utf8'));
assert.throws(() => requireResponseFits({ success: true, paths: [{ path: 'x'.repeat(2097152) }] }, 1048576), /cannot be returned/);
verified('fixed numeric range/peg survives new HEAD; oversized message retries with larger budget, impossible item errors explicitly');

const localExpected = parseLogXml(run(svn, ['log', '--xml', join(wc, 'target', 'base.txt')]));
run(svn, ['delete', `${targetUrl}/base.txt`, '-m', 'fixture remote deletion']);
const local = await collect({ paths: join(wc, 'target', 'base.txt'), maxBytes: 1048576 });
assert.deepEqual(local.entries, localExpected);
const multi = await collect({ paths: [url, 'target', 'other'], revisionRange: range(pathsRevision, 1), limit: 8 });
const multiExpected = parseLogXml(run(svn, ['log', '--xml', '-r', `${pathsRevision}:1`, url, 'target', 'other']));
assert.deepEqual(multi.entries, multiExpected);
verified('working-copy BASE/old peg works after remote deletion; URL plus relative targets stays compatible');

run(svn, ['copy', `${targetUrl}@${pathsRevision}`, `${url}/branch`, '-m', 'fixture branch']);
const branchWc = join(fixture, 'branch-wc');
run(svn, ['checkout', `${url}/branch`, branchWc]);
for (let index = 0; index < 20; index += 1) writeFileSync(join(branchWc, `path-${index}.txt`), 'branch change');
run(svn, ['commit', '-m', 'fixture merged changes'], branchWc);
run(svn, ['update'], wc);
run(svn, ['merge', `${url}/branch`, join(wc, 'target')], wc);
run(svn, ['commit', '-m', 'fixture merge history'], wc);
const mergedRevision = 52;
const mergedPage = await handleLog({ paths: targetUrl, revisionRange: range(mergedRevision, mergedRevision), useMergeHistory: true, verbose: true, pathLimit: 1 });
const mergedFull = parseLogXml(run(svn, ['log', '--xml', '-g', '-v', '-r', String(mergedRevision), targetUrl]));
assert.ok(mergedPage.entries[0].children?.length > 0);
const child = mergedPage.entries[0].children[0];
const childPaths = [...child.paths];
let childCursor = child.pathsPage.nextCursor;
while (childCursor) {
  const page = await handleLogPaths({ cursor: childCursor, limit: 3 });
  childPaths.push(...page.paths);
  childCursor = page.nextCursor;
}
assert.deepEqual(childPaths, mergedFull[0].children[0].paths);
assert.equal(mergedPage.complete, false);
const mergedHistory = await collect({ paths: targetUrl, revisionRange: range(mergedRevision, 49), useMergeHistory: true, limit: 1 });
assert.deepEqual(mergedHistory.entries, parseLogXml(run(svn, ['log', '--xml', '-g', '-r', `${mergedRevision}:49`, targetUrl])));
verified('merge-history children retain fields, paginate nested changed paths, and use top-level lookahead correctly');
const stopped = await collect({ paths: `${url}/branch`, stopOnCopy: true, limit: 1 });
assert.deepEqual(stopped.entries, parseLogXml(run(svn, ['log', '--xml', '--stop-on-copy', `${url}/branch`])));
const dated = await handleLog({ paths: targetUrl, revisionRange: { start: { type: 'date', value: '2000-01-01T00:00:00Z' }, end: { type: 'number', value: pathsRevision } }, limit: 1000 });
assert.equal(dated.range.start, 0);
assert.deepEqual(dated.entries, [...expected].reverse());
const head = await handleLog({ paths: targetUrl, revisionRange: { start: { type: 'head' }, end: { type: 'number', value: mergedRevision } } });
assert.equal(head.range.start, mergedRevision);
await assert.rejects(handleLog({ paths: targetUrl, revisionRange: range(mergedRevision + 1, 1) }), /exceeds the fixed HEAD/);
verified('stopOnCopy, date-to-numeric and HEAD boundary resolution remain correct; future revisions fail');

const status = parseStatusResultXml('<status><target path="wc"><entry path="normal-tree"><wc-status item="normal" props="none" revision="11" tree-conflicted="true" switched="true" wc-locked="true"/></entry><entry path="clean"><wc-status item="normal" props="none" revision="7"/></entry><against revision="20"/></target></status>');
assert.equal(status.entries[0].treeConflicted, true);
assert.equal(status.entries[0].status, 'normal');
assert.equal(status.entries[0].switched, true);
assert.equal(status.entries[0].wcLocked, true);
assert.equal(status.entries[1].treeConflicted, false);
assert.deepEqual(status.entries.map((entry) => entry.revision), [11, 7]);
assert.equal(status.targets[0].checkedRevision, 20);
verified('item=normal tree conflict, clean status, switched/wcLocked, mixed BASE and checked revision retained');

const client = new Client({ name: 'p0-regression', version: '1.0.0' });
const transport = new StdioClientTransport({ command: process.execPath, args: [join(build, 'index.js')], cwd: fixture, env: { TSVN_MCP_LOG_DIR: join(fixture, 'logs') }, stderr: 'pipe' });
await client.connect(transport);
try {
  const tools = (await client.listTools()).tools;
  assert.ok(tools.find((tool) => tool.name === 'svn_log_paths'));
  assert.ok(tools.find((tool) => tool.name === 'svn_log').inputSchema.properties.cursor);
  const result = await client.callTool({ name: 'svn_log', arguments: { paths: targetUrl, revisionRange: range(pathsRevision, 0), limit: 3, maxBytes: 4096 } });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4096);
  assert.equal(result.isError, undefined);
  const page = JSON.parse(result.content[0].text);
  assert.equal(page.returnedCount, 3);
  const continued = await client.callTool({ name: 'svn_log', arguments: { cursor: page.nextCursor, maxBytes: 4096 } });
  assert.equal(continued.isError, undefined);
  assert.ok(JSON.parse(continued.content[0].text).entries[0].revision < page.entries.at(-1).revision);
  const pathResult = await client.callTool({ name: 'svn_log', arguments: { paths: targetUrl, revisionRange: range(pathsRevision, pathsRevision), verbose: true, pathLimit: 1, maxBytes: 4096 } });
  const pathPage = JSON.parse(pathResult.content[0].text).entries[0].pathsPage;
  const continuation = await client.callTool({ name: 'svn_log_paths', arguments: { cursor: pathPage.nextCursor, maxBytes: 4096 } });
  assert.equal(continuation.isError, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(continuation)) <= 4096);
  const mismatched = await client.callTool({ name: 'svn_log_paths', arguments: { cursor: pathPage.nextCursor, revision: 1 } });
  assert.equal(mismatched.isError, true);
  const bad = await client.callTool({ name: 'svn_log', arguments: { cursor: 'invalid' } });
  assert.equal(bad.isError, true);
  assert.equal(JSON.parse(bad.content[0].text).success, false);
  const foreign = await client.callTool({ name: 'svn_log', arguments: { cursor: first.nextCursor } });
  assert.equal(foreign.isError, true);
  verified('isolated stdio MCP lists real tools, handles cursor-only continuation/defaults and paths; errors are isError=true');
} finally {
  await client.close();
}

const reference = process.env.SVN_MCP_REFERENCE_XML;
if (reference) {
  const xml = readFileSync(reference, 'utf8');
  const entries = parseLogXml(xml);
  assert.equal(entries.length, 42);
  assert.equal(entries.reduce((total, entry) => total + (entry.paths?.length ?? 0), 0), 372);
  assert.equal(entries.filter((entry) => entry.revision !== 256484).length, 41);
  verified(`read-only production reference: 42 entries / 41 after boundary exclusion / 372 paths / ${Buffer.byteLength(xml)} bytes`);
}
mkdirSync(join(fixture, 'evidence'));
writeFileSync(join(fixture, 'evidence', 'summary.json'), JSON.stringify({ checks, fixture, expectedRevisions: expected.map((entry) => entry.revision), bytePageCounts: byteBound.pages.map((page) => page.returnedCount), beforePaths, pathsRevision, afterHead }, null, 2));
console.log(`Completed ${checks} regression groups; fixture and evidence retained at ${fixture}`);
