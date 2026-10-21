#!/usr/bin/env node
// Builds a release in an ISOLATED staging directory (never in the running production tree) and verifies it. The documented deployment staging step.
//   node scripts/stage-release.mjs <git-rev> <stagingDir>        export `git archive <rev>` of the repository containing this script
//   node scripts/stage-release.mjs --worktree <stagingDir>       copy the working tree (tracked + untracked, not ignored) — used by the packaging regression test
// node_modules is symlinked from the repository (nothing is downloaded or installed). Runs `npm run build` (tsc + executable bins) then verify-dist.
import {cpSync,existsSync,mkdirSync,readdirSync,symlinkSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync,spawnSync} from 'node:child_process';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const args=process.argv.slice(2);
const worktree=args[0]==='--worktree';const rev=worktree?null:args[0];const destArg=args[1];
if(!destArg||(!worktree&&!rev)){console.error('usage: stage-release.mjs <git-rev> <stagingDir> | --worktree <stagingDir>');process.exit(2);}
const dest=resolve(destArg);
if(existsSync(dest)&&readdirSync(dest).length){console.error('stage-release: staging directory must be empty: '+dest);process.exit(2);}
mkdirSync(dest,{recursive:true});
if(worktree){
 const files=execFileSync('git',['ls-files','-z','--cached','--others','--exclude-standard'],{cwd:repo,encoding:'utf8'}).split('\0').filter(Boolean);
 for(const f of files){if(!existsSync(join(repo,f)))continue;mkdirSync(dirname(join(dest,f)),{recursive:true});cpSync(join(repo,f),join(dest,f),{preserveTimestamps:true});}
}else{
 const tar=spawnSync('sh',['-c',`git -C "${repo}" archive "${rev}" | tar -x -C "${dest}"`],{stdio:'inherit'});if(tar.status!==0)process.exit(1);
}
symlinkSync(join(repo,'node_modules'),join(dest,'node_modules'));
const build=spawnSync('npm',['run','build','--silent'],{cwd:dest,stdio:'inherit'});if(build.status!==0){console.error('stage-release: build failed');process.exit(1);}
const v=spawnSync(process.execPath,[join(dest,'scripts/verify-dist.mjs'),dest],{stdio:'inherit'});process.exit(v.status??1);
