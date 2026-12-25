// Copyright (c) Microsoft Corporation. Licensed under the MIT license.
import fs from 'node:fs';
const names = JSON.parse(fs.readFileSync(new URL('./process-environment.json', import.meta.url), 'utf8'));

export function candidateEnvironment(environment = process.env) {
  const values = new Map(Object.entries(environment).map(([name, value]) => [name.toUpperCase(), value]));
  return Object.fromEntries(names.filter(name => values.get(name.toUpperCase()))
    .map(name => [name, values.get(name.toUpperCase())]));
}
