#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { GitHubClient, parseRepoInput } = require('../lib/github');
const { sanitizeSubpath } = require('../lib/ssh-client');

const ROOT = path.join(__dirname, '..');
const DEFAULT_APPS_FILE = path.join(ROOT, 'default_apps.json');
const LOCAL_APP_MANIFEST = path.join(ROOT, 'app.json');
const ONLINE = process.argv.includes('--online');
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';

async function main() {
  const errors = [];

  if (!fs.existsSync(DEFAULT_APPS_FILE)) {
    console.error('ERROR: default_apps.json not found');
    process.exit(1);
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(DEFAULT_APPS_FILE, 'utf8'));
  } catch (err) {
    console.error(`ERROR: default_apps.json is not valid JSON: ${err.message}`);
    process.exit(1);
  }

  if (typeof data !== 'object' || data === null || !Array.isArray(data.apps)) {
    console.error('ERROR: default_apps.json must be an object with an "apps" array');
    process.exit(1);
  }

  const localManifest = fs.existsSync(LOCAL_APP_MANIFEST)
    ? JSON.parse(fs.readFileSync(LOCAL_APP_MANIFEST, 'utf8'))
    : null;
  const selfRepo = (process.env.GITHUB_REPOSITORY || 'Radiotechniman/com.obtainium.rtm').toLowerCase();

  const seenIds = new Set();
  const seenRepos = new Set();
  const gh = new GitHubClient({ token: GITHUB_TOKEN });

  for (let i = 0; i < data.apps.length; i += 1) {
    const entry = data.apps[i];
    const label = `apps[${i}] (${(entry && entry.id) || (entry && entry.repo) || 'unknown'})`;

    if (!entry || typeof entry !== 'object') {
      errors.push(`${label}: entry must be an object`);
      continue;
    }

    if (typeof entry.id !== 'string' || !entry.id.trim()) {
      errors.push(`${label}: missing non-empty "id"`);
    } else if (seenIds.has(entry.id.toLowerCase())) {
      errors.push(`${label}: duplicate "id" (${entry.id})`);
    } else {
      seenIds.add(entry.id.toLowerCase());
    }

    if (typeof entry.name !== 'string' || !entry.name.trim()) {
      errors.push(`${label}: missing non-empty "name"`);
    }

    let parsedRepo = null;
    try {
      parsedRepo = parseRepoInput(entry.repo);
      if (parsedRepo.fullName !== entry.repo) {
        errors.push(`${label}: "repo" must use normalized "owner/repo" format (got "${entry.repo}")`);
      }
    } catch (_) {
      errors.push(`${label}: invalid "repo" (${entry.repo})`);
    }

    let cleanSubpath = '';
    if (entry.subpath !== undefined) {
      if (typeof entry.subpath !== 'string') {
        errors.push(`${label}: "subpath" must be a string`);
      } else {
        try {
          cleanSubpath = sanitizeSubpath(entry.subpath);
        } catch (err) {
          errors.push(`${label}: ${err.message}`);
        }
      }
    }

    if (entry.ref !== undefined && typeof entry.ref !== 'string') {
      errors.push(`${label}: "ref" must be a string`);
    }

    if (entry.runNpmInstall !== undefined && typeof entry.runNpmInstall !== 'boolean') {
      errors.push(`${label}: "runNpmInstall" must be a boolean`);
    }

    if (parsedRepo) {
      const repoKey = `${parsedRepo.fullName.toLowerCase()}::${cleanSubpath.toLowerCase()}`;
      if (seenRepos.has(repoKey)) {
        errors.push(`${label}: duplicate repo+subpath (${repoKey})`);
      } else {
        seenRepos.add(repoKey);
      }
    }

    if (ONLINE && parsedRepo) {
      if (parsedRepo.fullName.toLowerCase() === selfRepo && localManifest) {
        if (localManifest.sdk !== 3) {
          errors.push(`${label}: local app.json must be SDK v3`);
        }
        if (entry.id && localManifest.id && entry.id !== localManifest.id) {
          errors.push(`${label}: id "${entry.id}" does not match local app.json id "${localManifest.id}"`);
        }
        console.log(`✓ ${entry.repo} (local workspace manifest: id=${localManifest.id}, sdk=${localManifest.sdk})`);
        continue;
      }

      try {
        const repoRes = await gh.apiGet(`/repos/${parsedRepo.fullName}`);
        if (repoRes.status !== 200 || !repoRes.data) {
          errors.push(`${label}: GitHub repo "${parsedRepo.fullName}" not reachable (HTTP ${repoRes.status})`);
          continue;
        }
        const targetRef = (entry.ref && entry.ref.trim()) || repoRes.data.default_branch || 'main';
        const prefix = cleanSubpath ? `${cleanSubpath}/` : '';
        let manifest = null;

        for (const candidate of [`${prefix}app.json`, `${prefix}.homeycompose/app.json`]) {
          const fileRes = await gh.apiGet(`/repos/${parsedRepo.fullName}/contents/${candidate}?ref=${encodeURIComponent(targetRef)}`);
          if (fileRes.status === 200 && fileRes.data && fileRes.data.content) {
            manifest = JSON.parse(Buffer.from(fileRes.data.content, 'base64').toString('utf8'));
            break;
          }
        }

        if (!manifest) {
          errors.push(`${label}: neither app.json nor .homeycompose/app.json found at ${parsedRepo.fullName}@${targetRef}`);
          continue;
        }
        if (manifest.sdk !== 3) {
          errors.push(`${label}: expected Homey SDK v3, found sdk=${manifest.sdk}`);
          continue;
        }
        if (entry.id && manifest.id && entry.id !== manifest.id) {
          errors.push(`${label}: id "${entry.id}" does not match manifest id "${manifest.id}"`);
          continue;
        }
        console.log(`✓ ${entry.repo}@${targetRef} (id=${manifest.id}, version=${manifest.version || '?'}, sdk=${manifest.sdk})`);
      } catch (err) {
        errors.push(`${label}: online check failed: ${err.message}`);
      }
    } else if (!ONLINE) {
      console.log(`✓ ${entry.id} (${entry.repo})`);
    }
  }

  if (errors.length > 0) {
    console.error('\nValidation failed:');
    for (const e of errors) console.error(`  ✖ ${e}`);
    process.exit(1);
  }

  console.log(`\nValidated ${data.apps.length} entries in default_apps.json${ONLINE ? ' (online GitHub SDK v3 checks passed)' : ''}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
