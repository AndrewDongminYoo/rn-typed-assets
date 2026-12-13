'use strict';

const assert = require('assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cliPath = path.join(__dirname, '..', 'src', 'cli.js');

const makeTempProject = () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-cli-'));

  const writeFile = (relativePath, content = 'test') => {
    const absolutePath = path.join(projectRoot, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, content);
  };

  return { projectRoot, writeFile };
};

const runCli = (projectRoot, args) =>
  spawnSync(process.execPath, [cliPath, ...args, '--root', projectRoot], {
    cwd: projectRoot,
    encoding: 'utf8',
  });

const snapshotFiles = (root, directory = '') =>
  fs
    .readdirSync(path.join(root, directory), { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap((entry) => {
      const relativePath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        return snapshotFiles(root, relativePath);
      }

      return [
        [
          relativePath,
          fs.readFileSync(path.join(root, relativePath), 'base64'),
        ],
      ];
    });

describe('cli', () => {
  describe('command option safety', () => {
    let project;

    beforeEach(() => {
      project = makeTempProject();
      project.writeFile('src/assets/used.png', Buffer.from([0, 255]));
      project.writeFile('src/assets/unused.png', Buffer.from([128, 0]));
      project.writeFile(
        'src/App.tsx',
        "const used = require('./assets/used.png');\n",
      );

      const result = runCli(project.projectRoot, ['generate']);
      assert.equal(result.status, 0, result.stderr);
    });

    afterEach(() => {
      fs.rmSync(project.projectRoot, { recursive: true });
    });

    test.each([
      ['audit', ['--fix', '--help']],
      ['generate', ['--inplace', '-h']],
      ['organize', ['src/assets', '--help']],
    ])('%s %j prints help without modifying files', (command, args) => {
      const { projectRoot } = project;
      const before = snapshotFiles(projectRoot);
      const result = runCli(projectRoot, [command, ...args]);

      expect(snapshotFiles(projectRoot)).toEqual(before);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Usage: rn-typed-assets');
    });

    test.each(['audit', 'generate', 'organize'])(
      '%s --help exits before loading configuration',
      (command) => {
        const { projectRoot, writeFile } = project;
        writeFile(
          'rn-typed-assets.config.js',
          'throw new Error("Config loaded");',
        );
        const before = snapshotFiles(projectRoot);
        const result = runCli(projectRoot, [command, '--help']);

        expect(snapshotFiles(projectRoot)).toEqual(before);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Usage: rn-typed-assets');
      },
    );

    test.each([
      ['audit', ['--fix', '--dry-run'], '--dry-run'],
      ['generate', ['--inplace', '--dry-run'], '--dry-run'],
      ['organize', ['src/assets', '--dry-run'], '--dry-run'],
      ['audit', ['--fix', '--unknown=value'], '--unknown'],
      ['audit', ['--fix', '--types', '--dry-run'], '--types'],
      ['generate', ['--fix'], '--fix'],
      ['organize', ['src/assets', '--inplace'], '--inplace'],
    ])(
      '%s %j rejects invalid options without modifying files',
      (command, args, option) => {
        const { projectRoot } = project;
        const before = snapshotFiles(projectRoot);
        const result = runCli(projectRoot, [command, ...args, '--output=json']);

        expect(snapshotFiles(projectRoot)).toEqual(before);
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          ok: false,
          command,
          error: { message: expect.stringContaining(option) },
        });
      },
    );

    test('audit --fix removes the unused file and regenerates the registry', () => {
      const { projectRoot } = project;
      const result = runCli(projectRoot, ['audit', '--fix', '--output=json']);

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).data.deletedFiles).toEqual([
        'src/assets/unused.png',
      ]);
      expect(
        fs.existsSync(path.join(projectRoot, 'src/assets/unused.png')),
      ).toBe(false);
      expect(
        fs.readFileSync(path.join(projectRoot, 'src/assets/used.png')),
      ).toEqual(Buffer.from([0, 255]));
      const generatedModule = fs.readFileSync(
        path.join(projectRoot, 'src/generated/assets.gen.ts'),
        'utf8',
      );
      expect(generatedModule).toContain('used: require');
      expect(generatedModule).not.toContain('unused: require');
      expect(runCli(projectRoot, ['audit']).status).toBe(0);
    });
  });

  test('organize moves legacy plural folders into configured generate roots', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/svgs/logo.svg', '<svg />');
    writeFile('src/assets/lotties/loading.json', '{}');

    const result = runCli(projectRoot, [
      'organize',
      'src/assets',
      '--types=svg,lottie',
    ]);

    expect(result.status).toBe(0);
    expect(
      fs.existsSync(path.join(projectRoot, 'src/assets/svg/logo.svg')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(projectRoot, 'src/assets/lottie/loading.json')),
    ).toBe(true);
    const generatedModule = fs.readFileSync(
      path.join(projectRoot, 'src/generated/assets.gen.ts'),
      'utf8',
    );

    expect(generatedModule).toContain(
      "logo: require('../assets/svg/logo.svg')",
    );
    expect(generatedModule).toContain(
      "loading: require('../assets/lottie/loading.json')",
    );
  });

  test('organize rewrites a require for an asset moved from a legacy root', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/svgs/logo.svg', '<svg />');
    writeFile('src/assets/svg/.keep');
    writeFile(
      'src/App.tsx',
      "const logo = require('./assets/svgs/logo.svg');\n",
    );

    const result = runCli(projectRoot, [
      'organize',
      'src/assets',
      '--types=svg',
      '--output=json',
    ]);

    expect(result.status).toBe(0);

    const envelope = JSON.parse(result.stdout.trim());
    const appSource = fs.readFileSync(
      path.join(projectRoot, 'src/App.tsx'),
      'utf8',
    );

    expect(envelope.data.rewrittenFiles).toBe(1);
    expect(appSource).toBe(
      "import { Svgs } from './generated/assets.gen';\n" +
        'const logo = Svgs.logo;\n',
    );
  });

  test('organize rewrites an import for an asset moved from a flat root', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/icon.svg', '<svg />');
    writeFile(
      'src/App.tsx',
      "import icon from './assets/icon.svg';\nconst logo = icon;\n",
    );

    const result = runCli(projectRoot, [
      'organize',
      'src/assets',
      '--types=svg',
      '--output=json',
    ]);

    expect(result.status).toBe(0);

    const envelope = JSON.parse(result.stdout.trim());
    const appSource = fs.readFileSync(
      path.join(projectRoot, 'src/App.tsx'),
      'utf8',
    );

    expect(envelope.data.rewrittenFiles).toBe(1);
    expect(appSource).toBe(
      "import { Svgs } from './generated/assets.gen';\n" +
        'const logo = Svgs.icon;\n',
    );
  });

  test('organize resolves the assets directory placed after a value-taking flag', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/svgs/logo.svg', '<svg />');

    const result = runCli(projectRoot, [
      'organize',
      '--output',
      'json',
      'src/assets',
      '--types=svg',
    ]);

    expect(result.status).toBe(0);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.ok).toBe(true);
    expect(envelope.data.movedFiles).toEqual([
      'src/assets/svgs/logo.svg -> src/assets/svg/logo.svg',
    ]);
    expect(
      fs.existsSync(path.join(projectRoot, 'src/assets/svg/logo.svg')),
    ).toBe(true);
  });

  test('generate --output json prints a single JSON envelope with entries', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/icons/home.png');
    writeFile('src/assets/lottie/loading.json', '{}');

    const result = runCli(projectRoot, [
      'generate',
      '--types=image,lottie',
      '--output',
      'json',
    ]);

    expect(result.status).toBe(0);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe('generate');
    expect(envelope.data.count).toBe(2);
    expect(
      envelope.data.entries.map((entry) => `${entry.type}:${entry.keyPath}`),
    ).toEqual(['image:icons.home', 'lottie:loading']);
  });

  test('generate --case snake produces snake_case keys', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/icons/home-button.png');

    const result = runCli(projectRoot, [
      'generate',
      '--types=image',
      '--case',
      'snake',
      '--output',
      'json',
    ]);

    expect(result.status).toBe(0);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.data.entries.map((entry) => entry.keyPath)).toEqual([
      'icons.home_button',
    ]);
  });

  test('generate --on-collision first drops duplicates and reports collisions', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/icons/home-button.png');
    writeFile('src/assets/icons/home_button.png');

    const result = runCli(projectRoot, [
      'generate',
      '--types=image',
      '--on-collision',
      'first',
      '--output',
      'json',
    ]);

    expect(result.status).toBe(0);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.ok).toBe(true);
    expect(envelope.data.count).toBe(1);
    expect(envelope.data.collisions).toHaveLength(1);
    expect(envelope.data.collisions[0].keyPath).toBe('icons.homeButton');
  });

  test('generate collision defaults to error and emits a JSON failure envelope', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/icons/home-button.png');
    writeFile('src/assets/icons/home_button.png');

    const result = runCli(projectRoot, [
      'generate',
      '--types=image',
      '--output',
      'json',
    ]);

    expect(result.status).toBe(1);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.ok).toBe(false);
    expect(envelope.command).toBe('generate');
    expect(envelope.error.message).toMatch(/Duplicate generated asset key/);
  });

  test('audit --output json emits a structured envelope', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/icons/home.png');

    expect(runCli(projectRoot, ['generate', '--types=image']).status).toBe(0);

    const result = runCli(projectRoot, [
      'audit',
      '--types=image',
      '--output',
      'json',
    ]);

    expect(result.status).toBe(0);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe('audit');
    expect(envelope.data.manifestMatchesFilesystem).toBe(true);
    expect(envelope.data.unusedEntries).toEqual(['image:icons.home']);
  });

  test('organize moves a flat asset directory into canonical subdirectories', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/logo.png');
    writeFile('src/assets/icon.svg', '<svg />');
    writeFile('src/assets/loading.json', '{}');

    const result = runCli(projectRoot, [
      'organize',
      'src/assets',
      '--output',
      'json',
    ]);

    expect(result.status).toBe(0);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.ok).toBe(true);
    expect(envelope.data.movedFiles.sort()).toEqual([
      'src/assets/icon.svg -> src/assets/svg/icon.svg',
      'src/assets/loading.json -> src/assets/lottie/loading.json',
      'src/assets/logo.png -> src/assets/images/logo.png',
    ]);
  });

  test('generate succeeds when a configured asset root does not exist', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/logo.png');

    const result = runCli(projectRoot, ['generate', '--output', 'json']);

    expect(result.status).toBe(0);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.ok).toBe(true);
    expect(envelope.data.count).toBe(1);

    const generatedModule = fs.readFileSync(
      path.join(projectRoot, 'src/generated/assets.gen.ts'),
      'utf8',
    );

    expect(generatedModule).toContain("logo: require('../assets/logo.png')");
    expect(generatedModule).toContain('export const Svgs = {} as const;');
  });

  test('organize reports a missing assets directory instead of exiting successfully', () => {
    const { projectRoot, writeFile } = makeTempProject();

    writeFile('src/assets/logo.png');

    const result = runCli(projectRoot, [
      'organize',
      'src/asset',
      '--output',
      'json',
    ]);

    expect(result.status).toBe(1);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.ok).toBe(false);
    expect(envelope.error.message).toBe(
      'Assets directory not found: src/asset',
    );
  });

  test('generate reports a project root that does not exist', () => {
    const { projectRoot } = makeTempProject();
    const missingRoot = path.join(projectRoot, 'no-such-project');

    const result = runCli(projectRoot, [
      'generate',
      '--root',
      missingRoot,
      '--output',
      'json',
    ]);

    expect(result.status).toBe(1);

    const envelope = JSON.parse(result.stdout.trim());

    expect(envelope.ok).toBe(false);
    expect(envelope.error.message).toBe(
      `Project root not found: ${missingRoot}`,
    );
    expect(fs.existsSync(missingRoot)).toBe(false);
  });
});
