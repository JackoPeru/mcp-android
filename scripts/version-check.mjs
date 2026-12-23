import fs from 'node:fs';

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const gradle = fs.readFileSync(new URL('../android/app/build.gradle', import.meta.url), 'utf8');
const bridge = fs.readFileSync(new URL('../bridge/server.js', import.meta.url), 'utf8');
const iosBridge = fs.readFileSync(new URL('../bridge/ios-server.js', import.meta.url), 'utf8');
const iosPlist = fs.readFileSync(new URL('../ios/MCPiOS/Info.plist', import.meta.url), 'utf8');
const iosProject = fs.readFileSync(new URL('../ios/project.yml', import.meta.url), 'utf8');
const iosDispatcher = fs.readFileSync(new URL('../ios/Sources/MCPiOSCore/RpcDispatcher.swift', import.meta.url), 'utf8');
const capabilityRouter = fs.readFileSync(new URL('../android/app/src/main/java/com/example/androidmcp/CapabilityRouter.java', import.meta.url), 'utf8');
const mcpConfig = fs.readFileSync(new URL('../mcp-config.example.json', import.meta.url), 'utf8');
const buildScript = fs.readFileSync(new URL('../build-android.ps1', import.meta.url), 'utf8');
const releaseWorkflow = fs.readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const publishScript = fs.readFileSync(new URL('../publish-release.ps1', import.meta.url), 'utf8');

const version = pkg.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`Invalid package version: ${version}`);
if (lock.version !== version || lock.packages?.['']?.version !== version) {
  fail('package-lock.json version does not match package.json');
}

const gradleVersion = gradle.match(/versionName\s+'([^']+)'/)?.[1];
if (gradleVersion !== version) fail(`Gradle versionName ${gradleVersion} != ${version}`);
const versionCode = Number(gradle.match(/versionCode\s+(\d+)/)?.[1]);
if (!Number.isInteger(versionCode) || versionCode < 1) fail('Gradle versionCode missing or invalid');

const bridgeVersion = bridge.match(/MCP_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1]
  ?? bridge.match(/new\s+McpServer\s*\(\s*\{\s*name\s*:\s*['"]android-private-mcp['"]\s*,\s*version\s*:\s*(?:MCP_VERSION|['"]([^'"]+)['"])/)?.[2]
  ?? bridge.match(/new\s+McpServer\s*\(\s*\{\s*name\s*:\s*['"]android-private-mcp['"]\s*,\s*version\s*:\s*['"]([^'"]+)['"]/)?.[1];
if (bridgeVersion !== version) fail(`MCP server version ${bridgeVersion} != ${version}`);

const iosBridgeVersion = iosBridge.match(/IOS_MCP_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1];
if (iosBridgeVersion !== version) fail(`iOS MCP server version ${iosBridgeVersion} != ${version}`);
const plistVersion = iosPlist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
if (plistVersion !== version) fail(`iOS Info.plist version ${plistVersion} != ${version}`);
const bundleVersion = Number(iosPlist.match(/<key>CFBundleVersion<\/key>\s*<string>(\d+)<\/string>/)?.[1]);
if (!Number.isInteger(bundleVersion) || bundleVersion < 1) fail('iOS Info.plist CFBundleVersion missing or invalid');
const projectBuild = Number(iosProject.match(/CURRENT_PROJECT_VERSION:\s*(\d+)/)?.[1]);
if (projectBuild !== bundleVersion) {
  fail(`ios/project.yml CURRENT_PROJECT_VERSION ${projectBuild} != Info.plist CFBundleVersion ${bundleVersion}`);
}
if (!iosProject.includes(`MARKETING_VERSION: ${version}`)) fail('ios/project.yml MARKETING_VERSION does not match package.json');
const iosDispatcherVersion = iosDispatcher.match(/static let version\s*=\s*"([^"]+)"/)?.[1];
if (iosDispatcherVersion !== version) fail(`iOS RpcDispatcher version ${iosDispatcherVersion} != ${version}`);

try {
  JSON.parse(mcpConfig);
} catch (error) {
  fail(`mcp-config.example.json is not valid JSON: ${error.message}`);
}

if (!buildScript.includes('mcp-android-$version-debug.apk')) {
  fail('build-android.ps1 does not derive the APK name from package.json version');
}

const toolDefinitions = bridge.match(/^\s*\['[a-z_]+', '/gm) ?? [];
const bridgeOnlyTools = bridge.match(/server\.registerTool\('android_[a-z_]+'/g) ?? [];
const toolCount = toolDefinitions.length + bridgeOnlyTools.length;
// Single source of truth is bridge/server.js definitions: tests must agree
// with it instead of version-check pinning its own hardcoded expectation.
const testSources = ['../tests/mcp.test.js', '../tests/transport.test.js']
  .map(relative => fs.readFileSync(new URL(relative, import.meta.url), 'utf8')).join('\n');
const expectedCounts = new Set([...testSources.matchAll(/tools\.length,\s*(\d+)/g)].map(match => Number(match[1])));
if (toolCount < 1) {
  fail(`MCP tool count drift: found ${toolCount} (update tests + docs)`);
}
for (const expected of expectedCounts) {
  if (expected !== toolCount) {
    fail(`MCP tool count drift: server has ${toolCount}, tests expect ${expected} (update tests + docs)`);
  }
}

const bridgeToolNames = [...bridge.matchAll(/^\s*\['([a-z_]+)', '/gm)].map(match => match[1]);
const missingInRouter = bridgeToolNames.filter(name => !capabilityRouter.includes(`"android_${name}"`));
if (missingInRouter.length) {
  fail(`CapabilityRouter is missing ${missingInRouter.length} bridge tools: ${missingInRouter.join(', ')}`);
}

const docs = ['../README.md', '../docs/acceptance.md']
  .map(relative => fs.readFileSync(new URL(relative, import.meta.url), 'utf8')).join('\n');
for (const match of docs.matchAll(/(\d+)\s+tool MCP|dei\s+(\d+)\s+tool/g)) {
  const claimed = Number(match[1] ?? match[2]);
  if (claimed !== toolCount) fail(`Docs claim ${claimed} MCP tools, server has ${toolCount}`);
}
const parityAndroidTools = fs.readFileSync(new URL('../docs/ios-parity.md', import.meta.url), 'utf8')
  .match(/`android_\*`\s*\((\d+) tool\)/)?.[1];
if (Number(parityAndroidTools) !== toolCount) {
  fail(`docs/ios-parity.md claims ${parityAndroidTools} Android tools, server has ${toolCount}`);
}

const iosToolDefinitions = iosBridge.match(/^\s*\['[a-z_]+', '/gm) ?? [];
const iosToolCount = iosToolDefinitions.length + 1; // +1 for ios_batch, registered separately
const iosTestSources = ['../tests/ios.test.js']
  .map(relative => fs.readFileSync(new URL(relative, import.meta.url), 'utf8')).join('\n');
const iosExpectedCounts = new Set([...iosTestSources.matchAll(/tools\.length,\s*(\d+)/g)].map(match => Number(match[1])));
if (iosToolCount < 1) {
  fail(`iOS MCP tool count drift: found ${iosToolCount} (update tests + docs)`);
}
for (const expected of iosExpectedCounts) {
  if (expected !== iosToolCount) {
    fail(`iOS MCP tool count drift: server has ${iosToolCount}, tests expect ${expected} (update tests + docs)`);
  }
}

if (releaseWorkflow.includes('--clobber') || releaseWorkflow.includes('gh release upload')) {
  fail('release workflow must not overwrite existing release assets');
}
if (!releaseWorkflow.includes('GITHUB_REF_NAME') || !releaseWorkflow.includes('gh release view "$RELEASE_TAG"')) {
  fail('release workflow must enforce main branch and reject existing tags');
}
if (!publishScript.includes('git branch --show-current') ||
    !publishScript.includes('git status --porcelain') ||
    !publishScript.includes('git fetch origin main') ||
    !publishScript.includes('git rev-parse origin/main')) {
  fail('publish-release.ps1 must require a clean main branch synchronized with origin/main');
}
if (publishScript.includes('--clobber') || publishScript.includes('gh release upload')) {
  fail('publish-release.ps1 must not overwrite existing release assets');
}

const releaseTag = process.env.RELEASE_TAG?.trim();
if (releaseTag) {
  const normalized = releaseTag.replace(/^v/i, '');
  if (normalized !== version) fail(`Release tag ${releaseTag} != v${version}`);
}

if (!process.exitCode) console.log(`Version consistency OK: ${version}`);
