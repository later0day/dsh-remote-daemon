#!/usr/bin/env node
//#region src/cli.d.ts
declare function daemonExitCode(command: 'enroll' | 'run', terminal: boolean): number;
declare function main(argv?: string[]): Promise<number>;
//#endregion
export { daemonExitCode, main };
//# sourceMappingURL=cli.d.ts.map