# @octomerge/api

Octomerge's TypeScript client for its API, as `otti` uses it.

## Install

```sh
npm install @octomerge/api --registry https://npm.octomerge.dev
```

## Use

```ts
import { R5dctlClient } from "@octomerge/api";

const client = new R5dctlClient({ baseUrl: "https://octomerge.dev", apiKey: process.env.OTTI_API_KEY });
console.log(await client.projects.list());
```

The model efforts are also exported from `@octomerge/api/model-efforts`. The manual: [TypeScript API client](https://docs.octomerge.dev/cli/api-client).

## How this package works

This package re-exports `@ricsam/r5d-api`, the client's working package, at exactly the same version: its main entry and its `model-efforts` entry. The working package keeps its own name so that installed clients keep updating.

## License

MIT License; see the LICENSE file. The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.
