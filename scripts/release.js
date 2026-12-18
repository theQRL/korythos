// Publishes the packages to npm, in the order of their dependencies, at the
// version their package.json names. A package that npm has at that version
// already is left as it is, so a release that stopped part way is run again.
//
//   node scripts/release.js --plan            says what would be published
//   node scripts/release.js --publish=latest  publishes under that tag
//   node scripts/release.js --verify          waits until npm serves them
//
// --otp=<code> is passed on to npm, for a publish by hand.
//
// A version older than what npm serves as latest is published under the
// tag "backfill", and latest stays where it is.
const { spawnSync } = require("child_process");
const path = require("path");
const semver = require("semver");

// The tag of a version that is older than the latest one.
const BACKFILL_TAG = "backfill";

// In the order of their dependencies: the plugin depends on the core.
const PACKAGES = ["packages/buidler-core", "packages/buidler-web3"];

function manifestOf(directory) {
  return require(path.join(__dirname, "..", directory, "package.json"));
}

function npm(args, options = {}) {
  return spawnSync("npm", args, {
    encoding: "utf8",
    shell: process.platform === "win32",
    ...options,
  });
}

const LOOKUP_ATTEMPTS = 3;

// How long a publication is waited for until npm serves it.
const VERIFY_ATTEMPTS = 40;
const VERIFY_INTERVAL_MS = 15000;

// What npm says of a package: the value that was asked for, or undefined
// where the registry says that there is no such package or version (404).
// An answer that says neither, as when the registry cannot be reached, is
// asked for again and is then an error: it is never taken for "not there",
// since that would publish under a tag chosen without knowing what npm has.
function lookup(spec, field) {
  let reason = "";
  for (let attempt = 1; attempt <= LOOKUP_ATTEMPTS; attempt++) {
    const result = npm(["view", spec, field, "--json"]);
    const output = (result.stdout || "").trim();

    let answer;
    let parsed = output === "";
    if (!parsed) {
      try {
        answer = JSON.parse(output);
        parsed = true;
      } catch (error) {
        reason = `an answer that cannot be read: ${output.slice(0, 200)}`;
      }
    }

    if (parsed) {
      const code =
        answer !== null && typeof answer === "object" && answer.error
          ? answer.error.code
          : undefined;
      if (code === "E404") {
        return undefined;
      }
      if (result.status === 0 && code === undefined) {
        // No output: the package is there, and has no such field.
        return answer;
      }
      reason = code || (result.stderr || "").trim().split("\n")[0] || "failed";
    }

    if (attempt < LOOKUP_ATTEMPTS) {
      sleep(2000 * attempt);
    }
  }

  return fail(`cannot ask npm for ${field} of ${spec} (${reason})`);
}

function isOnNpm(name, version) {
  return lookup(`${name}@${version}`, "version") === version;
}

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

function option(name) {
  const prefix = `--${name}=`;
  const arg = process.argv.slice(2).find((a) => a.startsWith(prefix));
  return arg === undefined ? undefined : arg.slice(prefix.length);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const manifests = PACKAGES.map((directory) => ({
  directory,
  name: manifestOf(directory).name,
  version: manifestOf(directory).version,
}));

// The packages are released together, at one version.
const version = manifests[0].version;
for (const manifest of manifests) {
  if (manifest.version !== version) {
    fail(
      `${manifest.name} is at ${manifest.version}, not at ${version} as ${manifests[0].name} is`
    );
  }
}

const flags = process.argv.slice(2);
const tag = option("publish");
const otp = option("otp");

if (flags.includes("--verify")) {
  // npm takes a publication in at once and serves it later: "may take a few
  // minutes to become available", and it has taken more than three. Each
  // package is waited for up to ten minutes.
  for (const { name } of manifests) {
    let served = false;
    for (let attempt = 1; attempt <= VERIFY_ATTEMPTS && !served; attempt++) {
      served = isOnNpm(name, version);
      if (!served) {
        console.log(
          `${name} not yet visible (attempt ${attempt}/${VERIFY_ATTEMPTS})`
        );
        if (attempt < VERIFY_ATTEMPTS) {
          sleep(VERIFY_INTERVAL_MS);
        }
      }
    }
    if (!served) {
      fail(
        `${name}@${version} is not served by the registry after ${
          (VERIFY_ATTEMPTS * VERIFY_INTERVAL_MS) / 60000
        } minutes. Run the release again: what was published is left as it is.`
      );
    }
    console.log(`${name}@${version} is on npm`);
  }
  process.exit(0);
}

const pending = manifests.filter(({ name }) => !isOnNpm(name, version));

if (flags.includes("--plan") || tag === undefined) {
  console.log(`version=${version}`);
  console.log(`release=${pending.length > 0}`);
  console.log(`names=${manifests.map(({ name }) => name).join(" ")}`);
  for (const { name } of pending) {
    console.error(`to publish: ${name}@${version}`);
  }
  if (pending.length === 0) {
    console.error(`every package is on npm at ${version}: nothing to release`);
  }
  process.exit(0);
}

// A version that was missed, and is older than what npm serves as latest,
// is published beside it: latest never goes back to an older version.
function tagFor(name) {
  if (tag !== "latest") {
    return tag;
  }

  const latest = lookup(name, "dist-tags.latest");
  if (latest === undefined) {
    // The registry says that nothing of it is there yet: a first release.
    return tag;
  }
  if (semver.valid(latest) === null) {
    fail(`cannot tell what npm serves as latest of ${name} (${latest})`);
  }

  return semver.lt(version, latest) ? BACKFILL_TAG : tag;
}

if (!/^[a-z][a-z0-9-]*$/.test(tag)) {
  fail(`${tag} is no tag to publish under`);
}

for (const { directory, name } of pending) {
  const under = tagFor(name);
  console.log(`publishing ${name}@${version} under ${under}`);
  // prepack builds the package before it is packed.
  const args = ["publish", "--access", "public", "--tag", under];
  if (otp !== undefined) {
    args.push("--otp", otp);
  }
  const result = npm(args, {
    cwd: path.join(__dirname, "..", directory),
    stdio: "inherit",
  });
  if (result.status !== 0) {
    fail(`${name}@${version} was not published`);
  }
}
