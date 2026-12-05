// oxlint-disable typescript/consistent-type-imports -- an ambient module cannot import a relative path
declare module 'virtual:fixtures' {
  export const fixtures: import('./graph/scenarios.ts').Fixture[];
}

declare module 'virtual:served' {
  export const served: Pick<import('../served.ts').ServedGraph, 'name' | 'title' | 'local' | 'verbs' | 'problems'>[];
}

declare module 'virtual:agentgraph-pages' {
  export const pages: (Pick<import('../plugins.ts').StudioPage, 'name' | 'title' | 'view'> & {
    href: string;
    instance: string;
  })[];
}
