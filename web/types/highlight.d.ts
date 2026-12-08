// The highlight.js build has no types; this is the part the web app uses.
declare module '@highlightjs/cdn-assets/es/highlight.min.js' {
  const hljs: {
    getLanguage(name: string): object | undefined;
    highlight(code: string, options: { language: string; ignoreIllegals?: boolean }): { value: string };
  };
  export default hljs;
}
