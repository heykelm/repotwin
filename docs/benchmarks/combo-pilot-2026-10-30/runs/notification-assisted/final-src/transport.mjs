export const recordingTransport = () => { const sent=[]; return {sent,send(recipient,payload) {sent.push({recipient,...payload});}}; };
