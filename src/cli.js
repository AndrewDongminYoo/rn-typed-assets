#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const { DEFAULT_CONFIG, loadConfig, mergeConfig } = require('./config');
const {
  collectAssetEntries,
  generateAssetsManifest,
  listFilesRecursively,
  parseCliArgs,
  parseTypesArg,
  writeGeneratedAssets,
} = require('./core');
const { listProjectSourceFiles } = require('./audit');
const { rewriteTypedAssetSource } = require('./codemod');
const {
  parseFlagValue,
  parseOutputArg,
  emitSuccess,
  emitFailure,
} = require('./output');

const USAGE = `
Usage: rn-typed-assets <command> [options]

Commands:
  generate              Generate typed asset registry (assets.gen.ts + assets.manifest.json)
  audit                 Audit asset usage against generated manifest
  organize <assetsDir>  Move assets into canonical subdirs and regenerate

Common options (all commands):
  --case <camel|snake>          Casing for generated asset keys (default: camel)
  --help, -h                   Show usage and exit
  --on-collision <error|first>  Key collision policy (default: error)
  --output <text|json>          Output format; json prints one machine-readable
                                envelope to stdout (default: text)
  --root <path>                 Project root directory (default: cwd)
  --config <path>               Path to config file (default: ./rn-typed-assets.config.js)

Options (generate):
  --types <types>     Comma-separated asset types (e.g. image,lottie)
  --inplace           Rewrite source files to update asset references

Options (audit):
  --types <types>     Comma-separated asset types
  --fix               Delete unused asset files and regenerate

Options (organize):
  --types <types>     Comma-separated asset types
`.trim();

const parseRootArg = (argv) => parseFlagValue(argv, '--root') ?? process.cwd();
const parseConfigArg = (argv) => parseFlagValue(argv, '--config');

const hasFlag = (argv, flag) => argv.includes(flag);

const COMMAND_FLAGS = {
  audit: '--fix',
  generate: '--inplace',
  organize: null,
};

const VALUE_FLAGS = new Set([
  '--types',
  '--root',
  '--config',
  '--case',
  '--on-collision',
  '--output',
]);

const validateOptions = (command, argv) => {
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }

    const [flag] = arg.split('=', 1);

    if (VALUE_FLAGS.has(flag)) {
      if (arg === flag) {
        const value = argv[i + 1];

        if (!value || value.startsWith('-')) {
          throw new Error(`Missing value for ${flag}`);
        }

        i += 1;
      }
    } else if (arg !== COMMAND_FLAGS[command]) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const expectedCount = command === 'organize' ? 1 : 0;

  if (positionals.length > expectedCount) {
    throw new Error(`Unexpected argument: ${positionals[expectedCount]}`);
  }

  return positionals;
};

const resolveConfig = (projectRoot, configFilePath) => {
  if (configFilePath) {
    return mergeConfig(DEFAULT_CONFIG, require(path.resolve(configFilePath)));
  }

  return loadConfig(projectRoot);
};

const applyCliOverrides = (config, argv) => {
  const keyCase = parseFlagValue(argv, '--case');
  const onCollision = parseFlagValue(argv, '--on-collision');

  if (keyCase == null && onCollision == null) {
    return config;
  }

  return mergeConfig(config, {
    ...(keyCase != null ? { keyCase } : {}),
    ...(onCollision != null ? { onCollision } : {}),
  });
};

const readGeneratedManifest = (projectRoot, config) => {
  const manifestPath = path.join(
    projectRoot,
    config.outputDir,
    'assets.manifest.json',
  );

  if (!fs.existsSync(manifestPath)) {
    return null;
  }

  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
};

const rewriteProjectSources = ({
  nextManifest,
  previousManifest,
  projectRoot,
  config,
}) => {
  let rewrittenFiles = 0;

  for (const filePath of listProjectSourceFiles(
    projectRoot,
    config.sourceRoots,
  )) {
    const absolutePath = path.join(projectRoot, filePath);
    const code = fs.readFileSync(absolutePath, 'utf8');
    const result = rewriteTypedAssetSource({
      code,
      filePath,
      nextManifest,
      previousManifest,
      projectRoot,
      config,
    });

    if (!result.changed) {
      continue;
    }

    fs.writeFileSync(absolutePath, result.code);
    rewrittenFiles += 1;
  }

  return rewrittenFiles;
};

const detectAssetType = (filePath, config) => {
  const extension = path.extname(filePath).toLowerCase();

  for (const [type, typeConfig] of Object.entries(config.types)) {
    if (typeConfig.extensions.has(extension)) {
      return type;
    }
  }

  return null;
};

const CANONICAL_SUBDIR = {
  image: 'images',
  svg: 'svg',
  lottie: 'lottie',
};

const LEGACY_SUBDIRS = {
  image: ['images'],
  svg: ['svg', 'svgs'],
  lottie: ['lottie', 'lotties'],
};

const isNestedPath = (parentPath, childPath) => {
  const relativePath = path.relative(parentPath, childPath);

  return (
    Boolean(relativePath) &&
    relativePath !== '..' &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath)
  );
};

const resolveOrganizeDestinationRoot = ({
  assetsAbsoluteDir,
  projectRoot,
  config,
  type,
}) => {
  const typeRootDir = config.types[type]?.rootDir;

  if (typeRootDir) {
    const configuredRoot = path.resolve(projectRoot, typeRootDir);

    if (isNestedPath(assetsAbsoluteDir, configuredRoot)) {
      return configuredRoot;
    }
  }

  return path.join(assetsAbsoluteDir, CANONICAL_SUBDIR[type] || type);
};

const resolveOrganizeRelativePath = ({
  absoluteFilePath,
  assetsAbsoluteDir,
  destinationRoot,
  type,
}) => {
  if (absoluteFilePath.startsWith(`${destinationRoot}${path.sep}`)) {
    return null;
  }

  for (const legacySubdir of LEGACY_SUBDIRS[type] || []) {
    const legacyRoot = path.join(assetsAbsoluteDir, legacySubdir);

    if (absoluteFilePath.startsWith(`${legacyRoot}${path.sep}`)) {
      return path.relative(legacyRoot, absoluteFilePath);
    }
  }

  return path.relative(assetsAbsoluteDir, absoluteFilePath);
};

const toEntryData = (entries) =>
  entries.map((entry) => ({
    type: entry.type,
    keyPath: entry.keyPath,
    filePath: entry.filePath,
    modulePath: entry.modulePath,
  }));

const collisionTextLines = (collisions) =>
  collisions.map(
    (collision) =>
      `Collision: kept ${collision.kept}, dropped ${collision.dropped} (key ${collision.type}:${collision.keyPath})`,
  );

// Trailing human-readable summary shared by `generate` and `organize`:
// collision notes, an optional rewrite count, then the generated-bindings line.
const summaryTextLines = ({ collisions, rewrittenFiles, count, types }) => [
  ...collisionTextLines(collisions),
  ...(rewrittenFiles > 0 ? [`Rewrote ${rewrittenFiles} source file(s).`] : []),
  `Generated ${count} asset bindings for types: ${types.join(', ')}`,
];

const runGenerate = (argv, projectRoot, config, output) => {
  const { types } = parseCliArgs(argv, config);
  const inplace = hasFlag(argv, '--inplace');
  const previousManifest = inplace
    ? readGeneratedManifest(projectRoot, config)
    : null;
  const { entries, manifest, collisions } = writeGeneratedAssets({
    projectRoot,
    types,
    config,
  });

  let rewrittenFiles = 0;

  if (inplace) {
    rewrittenFiles = rewriteProjectSources({
      nextManifest: manifest,
      previousManifest,
      projectRoot,
      config,
    });
  }

  emitSuccess({
    output,
    command: 'generate',
    data: {
      types,
      count: entries.length,
      rewrittenFiles,
      collisions,
      entries: toEntryData(entries),
    },
    textLines: summaryTextLines({
      collisions,
      rewrittenFiles,
      count: entries.length,
      types,
    }),
  });
};

const runAudit = (argv, projectRoot, config, output) => {
  const { main: auditMain } = require('./audit');
  const originalCwd = process.cwd;

  process.cwd = () => projectRoot;

  try {
    auditMain(argv, config, { output });
  } finally {
    process.cwd = originalCwd;
  }
};

const runOrganize = (argv, assetsDir, projectRoot, config, output) => {
  const types = parseTypesArg(parseFlagValue(argv, '--types'), config);

  if (!assetsDir) {
    throw new Error('The organize command requires an assets directory.');
  }

  const assetsAbsoluteDir = path.join(projectRoot, assetsDir);

  // Configured roots may legitimately be absent, but the directory named on the
  // command line is required: without this a typo would move nothing, regenerate
  // over the existing output and still exit 0.
  if (!fs.existsSync(assetsAbsoluteDir)) {
    throw new Error(`Assets directory not found: ${assetsDir}`);
  }

  const previousEntries = collectAssetEntries({ projectRoot, types, config });
  const movedFiles = [];
  const movedEntryPaths = [];

  for (const absoluteFilePath of listFilesRecursively(assetsAbsoluteDir)) {
    const type = detectAssetType(absoluteFilePath, config);

    if (!type || !types.includes(type)) {
      continue;
    }

    const destinationRoot = resolveOrganizeDestinationRoot({
      assetsAbsoluteDir,
      projectRoot,
      config,
      type,
    });

    const relativePath = resolveOrganizeRelativePath({
      absoluteFilePath,
      assetsAbsoluteDir,
      destinationRoot,
      type,
    });

    if (!relativePath) {
      continue;
    }

    const destinationPath = path.join(destinationRoot, relativePath);

    if (destinationPath === absoluteFilePath) {
      continue;
    }

    if (fs.existsSync(destinationPath)) {
      throw new Error(
        `Organize destination already exists: ${path.relative(projectRoot, destinationPath)}`,
      );
    }

    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.renameSync(absoluteFilePath, destinationPath);
    const previousFilePath = path
      .relative(projectRoot, absoluteFilePath)
      .split(path.sep)
      .join('/');
    const nextFilePath = path
      .relative(projectRoot, destinationPath)
      .split(path.sep)
      .join('/');

    movedFiles.push(`${previousFilePath} -> ${nextFilePath}`);
    movedEntryPaths.push({ type, previousFilePath, nextFilePath });
  }

  const { entries, manifest, collisions } = writeGeneratedAssets({
    projectRoot,
    types,
    config,
  });
  const previousEntryKeys = new Set(
    previousEntries.map((entry) => `${entry.type}:${entry.filePath}`),
  );

  for (const { type, previousFilePath, nextFilePath } of movedEntryPaths) {
    if (previousEntryKeys.has(`${type}:${previousFilePath}`)) {
      continue;
    }

    const nextEntry = entries.find(
      (entry) => entry.type === type && entry.filePath === nextFilePath,
    );

    if (nextEntry) {
      previousEntries.push({ ...nextEntry, filePath: previousFilePath });
    }
  }

  const previousManifest = generateAssetsManifest({
    entries: previousEntries,
    types,
    config,
  });
  const rewrittenFiles = rewriteProjectSources({
    nextManifest: manifest,
    previousManifest,
    projectRoot,
    config,
  });

  emitSuccess({
    output,
    command: 'organize',
    data: {
      types,
      count: entries.length,
      movedFiles,
      rewrittenFiles,
      collisions,
    },
    textLines: [
      ...movedFiles.map((value) => `Moved: ${value}`),
      ...summaryTextLines({
        collisions,
        rewrittenFiles,
        count: entries.length,
        types,
      }),
    ],
  });
};

const main = () => {
  const [, , command, ...rest] = process.argv;
  const knownCommand = Object.hasOwn(COMMAND_FLAGS, command);

  if (
    !command ||
    command === '--help' ||
    command === '-h' ||
    (knownCommand && (hasFlag(rest, '--help') || hasFlag(rest, '-h')))
  ) {
    console.log(USAGE);
    process.exit(0);
  }

  let output = 'text';

  try {
    output = parseOutputArg(rest);
  } catch (error) {
    emitFailure({ output: 'text', command, message: error.message });
    process.exit(1);
  }

  if (!knownCommand) {
    emitFailure({ output, command, message: `Unknown command: ${command}` });

    if (output === 'text') {
      console.log(USAGE);
    }

    process.exit(1);
  }

  try {
    const [assetsDir] = validateOptions(command, rest);
    const rootArg = parseRootArg(rest);
    const projectRoot = path.resolve(rootArg);

    // Every command resolves its project root here, so validating it once
    // covers all of them: a mistyped --root would otherwise leave every
    // configured asset root legitimately absent, and the run would create the
    // wrong directory, write empty output and exit 0.
    if (
      !fs.existsSync(projectRoot) ||
      !fs.statSync(projectRoot).isDirectory()
    ) {
      throw new Error(`Project root not found: ${rootArg}`);
    }
    const configFilePath = parseConfigArg(rest);
    const config = applyCliOverrides(
      resolveConfig(projectRoot, configFilePath),
      rest,
    );

    if (command === 'generate') {
      runGenerate(rest, projectRoot, config, output);
      return;
    }

    if (command === 'audit') {
      runAudit(rest, projectRoot, config, output);
      return;
    }

    runOrganize(rest, assetsDir, projectRoot, config, output);
  } catch (error) {
    emitFailure({ output, command, message: error.message });
    process.exit(1);
  }
};

main();
