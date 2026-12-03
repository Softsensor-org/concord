# Dependency install cache

`gov start` keeps its existing behavior unless a configured product repo sets
`dependencyStrategy: "link-shared"`. That value explicitly opts the repo into
dependency installation during start. A verified cache hit links the immutable
entry; a miss or unsupported condition installs privately and reports why. A
cache result is an install optimization only. It is never test, review, or gate
evidence.

## Configuration

The strategy is per repo in `coord/project.config.js`:

```js
repos: {
  B: {
    path: "backend",
    dependencyStrategy: "link-shared",
    // Empty by default. Add only environment inputs used by install scripts.
    declaredEnv: ["BUILD_FLAVOR"],
  },
}
```

Without that explicit value, start behavior is unchanged. The current shared
implementation supports npm with version 3 `package-lock.json` or
`npm-shrinkwrap.json`, provided neither the root package nor a locked dependency
has install lifecycle scripts. Other package managers, missing lockfiles,
local/file/workspace/link/git dependencies, credential-bearing project
`.npmrc` files, lifecycle scripts, unreadable inputs, and unrepresented install
conditions use a private install.

Sharing also requires host-specific `dependencyInstallCache` settings:

```js
dependencyInstallCache: {
  root: "/var/cache/coord-dependencies",
  builderUid: 0,
  readerGid: 2202,
  serviceCommand: "/usr/local/libexec/coord-dependency-cache-service",
}
```

The host must also provision a root-owned, non-writable
`/etc/coord/dependency-install-cache.json`. It pins the same `root`,
`serviceCommand`, `builderUid`, and `readerGid`, plus `serviceScript`, an
absolute `npmCommand`, a non-root `installerUid` and `installerGid`, and
`allowedSourceRoots`. `serviceCommand` must be a fixed root-owned executable;
`serviceScript` must be the root-owned installed copy of the builder helper.
The service must always invoke that installed script and must not accept an
interpreter or script path from the caller. The client sends only a compatibility
record and source path to the fixed service. The service revalidates both against
its own file before doing any cache work.

The host config shape is:

```json
{
  "root": "/var/cache/coord-dependencies",
  "serviceCommand": "/usr/local/libexec/coord-dependency-cache-service",
  "serviceScript": "/usr/local/libexec/coord-dependency-cache-builder.js",
  "builderUid": 0,
  "readerGid": 2202,
  "installerUid": 2203,
  "installerGid": 2203,
  "npmCommand": "/usr/local/libexec/npm",
  "allowedSourceRoots": ["/srv/coord/worktrees"]
}
```

The cache root must already exist, be owned by the builder UID and reader GID,
and have no reader-writable or world-accessible path component. The builder
service runs as the configured builder identity. It creates its staging entry
under that identity, copies source into a separate temporary build directory,
and runs `npm ci` as the dedicated non-root installer identity, which cannot
write the cache. Before promotion, the service validates and copies the install
tree into builder-owned staging, checks the digest again, writes metadata, and
atomically renames the completed entry. Readers must belong to the configured
group and use a non-root UID distinct from both the builder and the installer. Reserve the installer account for the service so readers cannot alter its temporary install tree. The CLI never creates
users, groups, directories, ACLs, mounts, or host permissions. Missing or
invalid service configuration causes a private install.

The builder service is trusted and must be installed outside the writable
checkout. The CLI rejects caller-controlled interpreter/script command arrays.
A builder failure, lock contention, or incompatible entry falls back privately.
A crash can leave a per-key lock or staging directory; the engine does not steal
locks or delete cache data. An operator must confirm no builder is active before
removing stale `.locks` or `.staging-*` entries.

## Identity and verification

An entry key binds the exact lockfile hash, normalized source tree hash, npm version, Node version and ABI,
OS, architecture, install argv, sanitized project `.npmrc` hash, hashes of
declared environment values, and hashes of the allowlisted install environment
passed to the service. Raw environment values and credentials are not written
to cache metadata. User and global npm config files are excluded from the
isolated builder; project `.npmrc` remains in scope, but credential-bearing
project config forces a private install.

The service copies the worktree source into a private install workspace, runs
`npm ci` as the separate installer identity, then copies only validated output
into builder-owned staging. It hashes every regular file plus path, size, mode, directory and
relative symlink target under `node_modules`, then writes metadata and
atomically renames the complete entry into place. Symlinks that escape the
entry, dangling links, hard-linked files, unsupported file types, corrupt
metadata, and content mismatches are rejected. Published entries are owned by
the builder, group-readable by readers, and read-only to readers. Verification
is repeated before each link.

Only the `node_modules` link inside the new worktree is created or removed by
worktree operations. Cleanup does not delete cache entries. Retention is
therefore manual and entries remain until an operator performs reviewed host
cleanup. No eviction policy is enabled because live worktrees may still link an
entry.

## Operational checks

- Confirm the root-owned service executable and config, cache root owner, reader
  GID, group membership, installer UID/GID, and allowed source roots before
  enabling `link-shared`.
- Keep `dependencyStrategy` private until the host reader/write boundary is
  verified. A current user who can change permissions or replace cache entries
  must use private installs.
- Declare additional environment inputs by variable name; changing a declared
  value changes the cache key. Do not add tokens to config files or logs.
- Use npm lockfiles generated for the target Node/package-manager toolchain.
- Review `gov start` output for `cache hit`, `cache built`, or a reasoned
  `private install` result. Run the configured gates normally after start.
- Never use cache-hit counts or cache content verification as a gate result.

This first implementation deliberately narrows support to npm and does not
provision hosts or install the privileged service. Until the host service and
separate installer identity are provisioned and validated, `gov start` uses the
private path. Add another package manager, automatic retention, or workspace
dependency rebinding only through a separately reviewed change.
