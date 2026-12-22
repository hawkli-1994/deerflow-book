#!/usr/bin/env node
/**
 * Zero-dependency CommonMark fenced code block validator.
 *
 * Enforces CommonMark Section 4.5 rules across Markdown files:
 *  - Closing fences must use the same character (` or ~) and at least the same
 *    length as the opening fence, with no trailing info string / text.
 *  - Every opened fenced code block must be properly closed before EOF.
 *  - Nested fences with shorter lengths (e.g. ``` inside ````markdown) or
 *    different fence characters (e.g. ~~~ inside ```) are allowed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const IGNORED_DIRS = new Set(['.git', 'node_modules']);
const IGNORED_REL_PATHS = new Set([
  path.join('.vitepress', 'dist'),
  path.join('.vitepress', 'cache'),
]);

/**
 * Validate fenced code blocks in a Markdown string.
 * @param {string} content
 * @returns {Array<{ line: number, message: string }>}
 */
export function validateCodeFences(content) {
  const lines = content.split(/\r?\n/);
  const errors = [];
  let open = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(FENCE_RE);
    if (!match) {
      continue;
    }

    const fence = match[2];
    const rest = match[3];
    const char = fence[0];
    const length = fence.length;
    const trimmedRest = rest.trim();

    if (!open) {
      // CommonMark §4.5: Info strings for backtick code blocks cannot contain backticks.
      if (char === '`' && rest.includes('`')) {
        continue;
      }
      open = {
        line: i + 1,
        char,
        length,
        raw: line.trim(),
      };
      continue;
    }

    if (char === open.char && length >= open.length) {
      if (trimmedRest === '') {
        open = null;
      } else {
        errors.push({
          line: i + 1,
          message: `closing fence has trailing text (${JSON.stringify(trimmedRest)}) for code block opened on line ${open.line}`,
        });
      }
    }
  }

  if (open) {
    errors.push({
      line: open.line,
      message: `unclosed code fence (${JSON.stringify(open.raw)})`,
    });
  }

  return errors;
}

/**
 * Recursively collect Markdown files from a path.
 * @param {string} targetPath
 * @param {string} rootDir
 * @param {string[]} result
 */
function collectMarkdownFiles(targetPath, rootDir, result) {
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    if (targetPath.endsWith('.md')) {
      result.push(targetPath);
    }
    return;
  }

  if (!stat.isDirectory()) {
    return;
  }

  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(targetPath, entry.name);
    const relPath = path.relative(rootDir, fullPath);
    if (entry.isDirectory() && IGNORED_REL_PATHS.has(relPath)) {
      continue;
    }
    if (entry.isDirectory()) {
      collectMarkdownFiles(fullPath, rootDir, result);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      result.push(fullPath);
    }
  }
}

function main() {
  const cwd = process.cwd();
  const cliTargets = process.argv.slice(2);
  const targets = cliTargets.length > 0 ? cliTargets.map((p) => path.resolve(cwd, p)) : [cwd];

  const files = [];
  for (const target of targets) {
    collectMarkdownFiles(target, cwd, files);
  }
  files.sort();

  let totalErrors = 0;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const errors = validateCodeFences(content);
    if (errors.length > 0) {
      const displayPath = path.relative(cwd, file) || file;
      for (const err of errors) {
        console.error(`${displayPath}:${err.line}: ${err.message}`);
        totalErrors += 1;
      }
    }
  }

  if (totalErrors > 0) {
    console.error(`\nFound ${totalErrors} code fence error(s) across ${files.length} Markdown file(s).`);
    process.exit(1);
  }

  console.log(`Checked ${files.length} Markdown file(s): all code fences are valid.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
