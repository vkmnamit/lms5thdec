#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveLmsMirror } from './dynamic-mirror-lms.mjs';

const workspace = path.dirname(fileURLToPath(import.meta.url));
const [dataDirectory, portValue] = process.argv.slice(2);
const candidates = dataDirectory ? [path.resolve(dataDirectory)] : [
  path.join(workspace, 'mirror-data'),
  path.join(workspace, 'output', 'lms-dynamic-rerun'),
  path.join(workspace, 'output', 'lms-dynamic'),
];
const directory = candidates.find(candidate => fs.existsSync(path.join(candidate, 'manifest.json')));
if (!directory) throw new Error('No LMS preview data found. Pass a directory containing manifest.json.');
const port = Number(portValue || 8897);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid preview port.');
serveLmsMirror(directory, port);
