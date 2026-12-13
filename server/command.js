// Only split the executable. Leave flags, quoting and shell syntax in the tail intact.
export function splitCommand(command) {
  const line = String(command || '').trim();
  const match = line.match(/^(?:"([^"]+)"|'((?:[^']|'')+)'|((?:[a-z]:[\\/]|\\\\).*?\.(?:exe|cmd|bat))|(\S+))(?=\s|$)/i);
  const token = match?.[0] || '';
  const program = match?.[1] ?? match?.[2]?.replace(/''/g, "'") ?? match?.[3] ?? match?.[4] ?? '';
  return { token, program, rest: line.slice(token.length) };
}

export function programName(command) {
  return splitCommand(command).program.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}
