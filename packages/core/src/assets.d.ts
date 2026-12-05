// Files imported `with { type: "text" }`: Bun inlines their text, so a compiled binary carries them.
declare module "*.sh" {
  const text: string;
  export default text;
}
