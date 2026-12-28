'use strict';
// Kept apart from mcp.js so the server's command line can use it without the MCP library.
const fs = require('fs');
const path = require('path');

/**
 * Guesses how to build/test a project when the user hasn't configured a
 * command themselves (settings.build.command / settings.test.command).
 * Checked in order; the first match wins. Returns null if nothing matched,
 * so the caller can ask the user to set one explicitly.
 */
function detectCommand(root, kind) {
  const has = (name) => fs.existsSync(path.join(root, name));
  if (has('package.json')) {
    try {
      const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts || {};
      if (kind === 'test' && scripts.test) return 'npm test';
      if (kind === 'build' && scripts.build) return 'npm run build';
    } catch { /* malformed package.json - fall through to the other detectors below */ }
  }
  if (has('go.mod')) return kind === 'test' ? 'go test ./...' : 'go build ./...';
  if (has('Cargo.toml')) return kind === 'test' ? 'cargo test' : 'cargo build';
  if (kind === 'test' && (has('pytest.ini') || has('conftest.py') || has('setup.py'))) return 'pytest';
  if (kind === 'build' && has('Makefile')) return 'make';
  if (kind === 'build' && has('tsconfig.json') && has('node_modules/.bin/tsc')) return 'npx tsc --noEmit';
  let names = [];
  try { names = fs.readdirSync(root); } catch { /* reported when the command runs */ }
  if (names.some((n) => /\.(sln|slnx|csproj|fsproj)$/i.test(n))) return `dotnet ${kind}`;
  if (has('pom.xml')) return kind === 'test' ? 'mvn test' : 'mvn compile';
  if (process.platform === 'win32' ? has('gradlew.bat') : has('gradlew')) return process.platform === 'win32' ? `.\\gradlew ${kind}` : `sh ./gradlew ${kind}`;
  if (kind === 'build' && has('build/CMakeCache.txt')) return 'cmake --build build';
  return null;
}

module.exports = { detectCommand };
