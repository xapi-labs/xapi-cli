import { selectedProfileName } from './config.ts';

// For generated CLI instructions only. Keep the validated name out of
// project files, deployment inputs and the build environment.
export function workerProfileArgs(): string[] {
  const name = selectedProfileName();
  return name ? ['--profile', name] : [];
}

export function workerCli(command: string, executable = 'xapi'): string {
  return [executable, 'workers', command, ...workerProfileArgs()].join(' ');
}
