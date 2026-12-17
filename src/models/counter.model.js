const { Schema, model } = require('mongoose');

/** Atomic sequence counters (e.g. unique order numbers). */
const counterSchema = new Schema({
  _id: { type: String, required: true },
  seq: { type: Number, required: true, default: 0 },
});

module.exports = model('Counter', counterSchema);
