// This one cannot be C#, so it stays JavaScript and is used from there.
const { twice } = require('./twice');
async function* ticks() { yield 1; yield 2; }
module.exports = async (say) => { for await (const t of ticks()) say(twice(t)); };
