/**
 * Framework detection and the per-framework conventions `scribase init`
 * follows: which env file to write, which variable names the framework exposes
 * to client code, and where the client module goes. Pure: callers pass the
 * facts about the directory in.
 */

export type Framework = 'next' | 'expo' | 'vite' | 'sveltekit' | 'node';

export interface ProjectFacts {
  /** Parsed package.json, or null when there is none. */
  packageJson: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | null;
  /** Whether a path relative to the project root exists. */
  exists: (relativePath: string) => boolean;
}

export interface FrameworkConventions {
  framework: Framework;
  /** The env file the framework loads in development. */
  envFile: string;
  /** Variable holding the project URL. */
  urlVar: string;
  /** Variable holding the public (anon) key. */
  anonKeyVar: string;
  /**
   * Variable for the service-role key, or null where any env value can end up
   * in a client bundle by mistake (Expo, Vite) — those projects never get it.
   */
  serviceRoleVar: string | null;
  /** Where the client module is written, relative to the root. */
  clientFile: string;
  /** How client code reads a variable (`process.env.X` or `import.meta.env.X`). */
  readEnv: (name: string) => string;
}

function hasDependency(facts: ProjectFacts, name: string): boolean {
  const pkg = facts.packageJson;
  return Boolean(pkg?.dependencies?.[name] ?? pkg?.devDependencies?.[name]);
}

/** Detects the framework from package.json dependencies and config files. */
export function detectFramework(facts: ProjectFacts): Framework {
  if (
    hasDependency(facts, 'next') ||
    ['next.config.js', 'next.config.mjs', 'next.config.ts'].some((file) => facts.exists(file))
  ) {
    return 'next';
  }
  if (hasDependency(facts, 'expo') || facts.exists('app.json') && hasDependency(facts, 'react-native')) {
    return 'expo';
  }
  // SvelteKit is itself a Vite project (it ships vite.config.ts and depends
  // on vite), so this check must come before the plain-Vite one below, or a
  // SvelteKit app would get Vite's conventions (VITE_ vars read via
  // `import.meta.env`, no server-side client) instead of its own ($env
  // modules, and a real service-role key since SvelteKit has a server).
  if (
    hasDependency(facts, '@sveltejs/kit') ||
    ['svelte.config.js', 'svelte.config.ts', 'svelte.config.mjs'].some((file) => facts.exists(file))
  ) {
    return 'sveltekit';
  }
  if (
    hasDependency(facts, 'vite') ||
    ['vite.config.ts', 'vite.config.js', 'vite.config.mjs'].some((file) => facts.exists(file))
  ) {
    return 'vite';
  }
  return 'node';
}

/** The conventions for a framework in a given directory layout. */
export function conventionsFor(framework: Framework, facts: ProjectFacts): FrameworkConventions {
  const typescript = facts.exists('tsconfig.json');
  const extension = typescript ? 'ts' : 'js';
  const processEnv = (name: string) => `process.env.${name}`;
  switch (framework) {
    case 'next':
      return {
        framework,
        envFile: '.env.local',
        urlVar: 'NEXT_PUBLIC_SUPABASE_URL',
        anonKeyVar: 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
        serviceRoleVar: 'SUPABASE_SERVICE_ROLE_KEY',
        clientFile: `${facts.exists('src') ? 'src/' : ''}lib/supabase.${extension}`,
        readEnv: processEnv,
      };
    case 'expo':
      return {
        framework,
        envFile: '.env',
        urlVar: 'EXPO_PUBLIC_SUPABASE_URL',
        anonKeyVar: 'EXPO_PUBLIC_SUPABASE_ANON_KEY',
        serviceRoleVar: null,
        clientFile: `${facts.exists('src') ? 'src/' : ''}lib/supabase.${extension}`,
        readEnv: processEnv,
      };
    case 'vite':
      return {
        framework,
        envFile: '.env.local',
        urlVar: 'VITE_SUPABASE_URL',
        anonKeyVar: 'VITE_SUPABASE_ANON_KEY',
        serviceRoleVar: null,
        clientFile: `src/lib/supabase.${extension}`,
        readEnv: (name) => `import.meta.env.${name}`,
      };
    case 'sveltekit':
      return {
        framework,
        // SvelteKit (via Vite) loads .env itself; unlike plain Vite, its own
        // $env/static/public convention (not VITE_-prefixed import.meta.env)
        // is what every SvelteKit + Supabase guide uses, so follow it exactly.
        envFile: '.env',
        urlVar: 'PUBLIC_SUPABASE_URL',
        anonKeyVar: 'PUBLIC_SUPABASE_ANON_KEY',
        // Unlike Vite/Expo (pure client bundles), SvelteKit has a real server
        // (hooks.server.ts, +page.server.ts) that can hold the secret key
        // behind $env/static/private, never shipped to the browser.
        serviceRoleVar: 'SUPABASE_SERVICE_ROLE_KEY',
        clientFile: `src/lib/supabase.${extension}`,
        // Unused for sveltekit: clientSource imports the $env/static/public
        // bindings by name instead of inlining a `readEnv` expression.
        readEnv: (name) => name,
      };
    case 'node':
      return {
        framework,
        envFile: '.env',
        urlVar: 'SUPABASE_URL',
        anonKeyVar: 'SUPABASE_ANON_KEY',
        serviceRoleVar: 'SUPABASE_SERVICE_ROLE_KEY',
        clientFile: `${facts.exists('src') ? 'src/' : ''}supabase.${typescript ? 'ts' : 'mjs'}`,
        readEnv: processEnv,
      };
  }
}

/** The client module `scribase init` writes (Scribase speaks the supabase-js API). */
export function clientSource(conventions: FrameworkConventions): string {
  const url = conventions.readEnv(conventions.urlVar);
  const key = conventions.readEnv(conventions.anonKeyVar);
  const typescript = conventions.clientFile.endsWith('.ts');
  // $env/static/public's exports are already typed `string` (SvelteKit fails
  // the build itself if one is missing), so a non-null assertion would just
  // be noise; every other framework's env read is typed as possibly
  // undefined, where the assertion earns its place.
  const bang = typescript && conventions.framework !== 'sveltekit' ? '!' : '';
  const lines = [
    "import { createClient } from '@supabase/supabase-js';",
    ...(conventions.framework === 'sveltekit' ? [`import { ${conventions.urlVar}, ${conventions.anonKeyVar} } from '$env/static/public';`] : []),
    '',
    `// Written by \`npx scribase init\`. The values come from ${conventions.envFile}.`,
    `export const supabase = createClient(${url}${bang}, ${key}${bang});`,
    '',
  ];
  if (conventions.framework === 'expo') {
    lines.splice(
      2,
      0,
      '// For sessions that survive app restarts, pass `auth: { storage: AsyncStorage }`',
      '// from @react-native-async-storage/async-storage as the third argument.',
    );
  }
  if (conventions.framework === 'node') {
    // Next.js/Vite/Expo each load their own env file before user code runs;
    // plain Node does not. Without this, `process.env.SUPABASE_URL` is
    // undefined the moment this file is imported and createClient throws
    // "supabaseUrl is required." — the exact next step `scribase init`
    // itself prints. `process.loadEnvFile` is a zero-dependency Node builtin
    // (stable since Node 20.12; this package already requires >=22.13).
    lines.splice(
      2,
      0,
      "// Plain Node has no built-in env-file loading (unlike Next.js/Vite/Expo), so load it here.",
      `try { process.loadEnvFile(); } catch { /* ${JSON.stringify(conventions.envFile)} is optional if the shell already sets these */ }`,
    );
  }
  return lines.join('\n');
}

/** The package manager a project uses, from its lockfile. */
export function packageManager(exists: (relativePath: string) => boolean): 'pnpm' | 'yarn' | 'bun' | 'npm' {
  if (exists('pnpm-lock.yaml')) return 'pnpm';
  if (exists('yarn.lock')) return 'yarn';
  if (exists('bun.lockb') || exists('bun.lock')) return 'bun';
  return 'npm';
}

/** The install command for supabase-js with a package manager. */
export function installCommand(manager: 'pnpm' | 'yarn' | 'bun' | 'npm'): [string, string[]] {
  const pkg = '@supabase/supabase-js';
  // npm's audit and funding lookups are extra registry round trips that add
  // seconds to init and change nothing about the install.
  return manager === 'npm' ? ['npm', ['install', pkg, '--no-audit', '--no-fund']] : [manager, ['add', pkg]];
}

/* ------------------------- native projects (PS2.4) ------------------------- */

/** A native app platform `scribase init` recognises without a package.json. */
export type NativePlatform = 'flutter' | 'swift' | 'android' | 'python';

/**
 * The native platform of a folder with no package.json: Flutter
 * (pubspec.yaml), Swift (Package.swift), Android or Kotlin (Gradle settings or
 * build files), Python (pyproject.toml or requirements.txt). A JavaScript
 * project is never native.
 */
export function detectNative(facts: ProjectFacts): NativePlatform | null {
  if (facts.packageJson) return null;
  if (facts.exists('pubspec.yaml')) return 'flutter';
  if (facts.exists('Package.swift')) return 'swift';
  if (['settings.gradle.kts', 'settings.gradle', 'build.gradle.kts', 'build.gradle'].some((file) => facts.exists(file))) {
    return 'android';
  }
  if (['pyproject.toml', 'requirements.txt', 'setup.py'].some((file) => facts.exists(file))) return 'python';
  return null;
}

/** What to do next in a native project: add the client library and type the tables. */
export function nativeNextSteps(
  platform: NativePlatform,
  ref: { organization_id: string; project_id: string; environment_id: string },
): string[] {
  const types = (lang: string, out: string) =>
    `type your tables: scribase gen types ${ref.organization_id} ${ref.project_id} ${ref.environment_id} --lang ${lang} --out ${out} (full CLI)`;
  switch (platform) {
    case 'flutter':
      return [
        'add the client: flutter pub add supabase_flutter',
        'pass SUPABASE_URL and SUPABASE_ANON_KEY from .env with --dart-define-from-file (never the service role key)',
        types('dart', 'lib/database_types.dart'),
      ];
    case 'swift':
      return [
        'add the client: .package(url: "https://github.com/supabase/supabase-swift.git", from: "2.55.0")',
        'create SupabaseClient(supabaseURL:supabaseKey:) with SUPABASE_URL and SUPABASE_ANON_KEY from .env',
        types('swift', 'Sources/DatabaseTypes.swift'),
      ];
    case 'android':
      return [
        'add the client: implementation(platform("io.github.jan-tennert.supabase:bom:3.8.0")) with postgrest-kt and auth-kt',
        'put SUPABASE_URL and SUPABASE_ANON_KEY from .env into BuildConfig fields (never the service role key)',
        types('kotlin', 'app/src/main/java/DatabaseTypes.kt'),
      ];
    case 'python':
      return [
        'add the client: pip install supabase',
        'create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_ANON_KEY"]) (the values are in .env)',
        types('python', 'database_types.py'),
      ];
  }
}
