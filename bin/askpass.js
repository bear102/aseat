// SSH_ASKPASS helper: ssh runs this to get the VPS password (passed in AT_VPS_PW, never on disk in plain text).
process.stdout.write((process.env.AT_VPS_PW || '') + '\n');
