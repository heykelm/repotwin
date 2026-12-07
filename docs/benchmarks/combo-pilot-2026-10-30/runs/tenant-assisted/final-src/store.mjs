export const createStore = docs => ({find: id => docs.find(d => d.id === id), all: () => [...docs]});
