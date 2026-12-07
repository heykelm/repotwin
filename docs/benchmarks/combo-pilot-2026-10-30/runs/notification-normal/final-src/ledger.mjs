export const createLedger = () => { const keys=new Set(); return {has:key=>keys.has(key),mark:key=>keys.add(key)}; };
