import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {dataDir} from '../config.js';
import type {Provider} from '../quota/cclimits-adapter.js';
export function providerCommand(provider:Provider,stateDir=dataDir){const name=provider==='antigravity'?'agy':provider;const managed=join(stateDir,'provider-cli','bin',name);return existsSync(managed)?managed:name;}
export function managedBinDirectory(stateDir=dataDir){return join(stateDir,'provider-cli','bin');}
