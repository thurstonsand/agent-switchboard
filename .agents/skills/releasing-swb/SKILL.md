---
name: releasing-swb
description: Prepares, tags, and verifies Agent Switchboard releases. Use when the user wants to release swb or choose the next release version.
---

# Release swb

## Choose the version

Check git state and inspect changes since the latest stable tag. Leave unrelated changes alone. If release changes are uncommitted, ask whether they belong in the release.

Compare `CHANGELOG.md`'s `[Unreleased]` section with those changes. Include user-facing fixes, features and install changes. Keep the user's wording if they edited the notes. Omit internal refactors. Commit any edits and get approval to push them to `main`. Wait for green CI.

Recommend at least a minor bump for new features, breaking changes and raised Node, OS or other non-pi minimums. Breaking changes require a major bump from 1.0 on. Fixes, dependency updates and a raised pi minimum alone are patches. Confirm the version unless the user already gave one.

## Release from main

With approval to release, run `mise run release X.Y.Z`. It checks that `main` is clean, matches `origin/main`, has green CI, has unreleased notes and advances the version in the root `package.json`. It builds and smoke-tests this host's binary, dates the changelog section, updates `package.json`, commits, tags with the notes and pushes `main` and the tag together.

If it fails after committing, inspect local and remote refs before retrying. Never move a published tag. A code fix needs a new patch release.

## Verify the release

Find the tag's run with `gh run list --workflow Release` and watch it to completion. `.github/workflows/release.yml` checks the tag against the root manifest and changelog, runs CI, creates the GitHub release and updates the Homebrew tap. If the tap update fails after publication, retry only the failed job.

Check `gh release view vX.Y.Z --json assets --jq '.assets[].name'` for `swb-linux-x64` and `swb-darwin-arm64`. Report the release commit, tag, workflow result, assets and any follow-up.
