// Presentation only. Access control and storage bindings stay on the server.
declare const __LIMING_SELF_HOSTED__: boolean;
export const selfHosted = typeof __LIMING_SELF_HOSTED__ !== "undefined" && __LIMING_SELF_HOSTED__;
