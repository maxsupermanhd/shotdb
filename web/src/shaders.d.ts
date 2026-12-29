// esbuild gives the text of the file.
declare module "*.wgsl" {
  const code: string;
  export default code;
}
declare module "*.glsl" {
  const code: string;
  export default code;
}
