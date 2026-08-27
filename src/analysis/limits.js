// What each method can and cannot do, in one place.
//
// Every module in this program carries its own caveat next to its own number,
// which is right, but it means the limitations are scattered across a dozen
// files and nobody reads all of them. This is the same information collected
// so it can be read in one sitting -- by an engineer deciding whether to trust
// an output, and by the command line, which prints it on request.
//
// The rule for adding an entry: `cannot` and `failsWhen` are not softenings of
// `does`. They are the conditions under which the number is wrong, stated so
// that someone can check whether they hold.

export const METHOD_LIMITS = {
  'steady-state solve': {
    does: 'Finds the heads and flows that satisfy mass and energy conservation exactly, for one instant.',
    cannot: 'Say anything about how the network got to that state, or whether the model it was given is true.',
    failsWhen:
      'Part of the network has no open path to a reservoir or tank. The solver reports that as singular and names ' +
      'the node rather than returning numbers.',
  },
  'extended period simulation': {
    does: 'Runs a sequence of steady states, carrying tank levels, demand patterns and simple controls between them.',
    cannot: 'Apply rule-based controls, which are read from an INP file and reported as ignored rather than obeyed.',
    failsWhen:
      'A tank empties or overflows, or a leak is large enough that it and the pressure it causes chase each other. ' +
      'Both are reported as warnings on the step where they happen.',
  },
  'leak model (FAVAD)': {
    does: 'Represents a leak as Q = C h^N1, with N1 between 0.5 for a rigid hole and 1.5 for a crack that opens under pressure.',
    cannot:
      'Tell you N1 for a leak you have not measured. Field studies report values from 0.5 to 2.79 with a median near 1.15, ' +
      'and the same leak gives different exponents at different pressures.',
    failsWhen:
      'It is used to convert a night flow into a daily volume without a pressure series. The night-day factor then ' +
      'defaults to 24 hours, which overstates the day because pressure -- and the leak -- peaks at night.',
  },
  'minimum night flow': {
    does: 'Measures how much water a district loses, using one meter and no model at all.',
    cannot: 'Say where. It is a quantity, not a location.',
    failsWhen:
      'The assumed legitimate night use is a large share of the measured flow. The leakage figure is then mostly a ' +
      'statement about the assumption. It is reported as a share for exactly that reason.',
  },
  'sensitivity matrix': {
    does:
      'Gives the exact derivative of every sensor with respect to a leak at every candidate, from the inverse of the ' +
      'converged Newton matrix. One factorisation and one solve per sensor.',
    cannot: 'Be exact for large leaks: it is a linearisation about the current operating point.',
    failsWhen:
      'The leak is a large fraction of supply. The error is measured rather than assumed -- verifySensitivity ' +
      're-simulates a sample and reports the median and worst relative error.',
  },
  localisation: {
    does: 'Ranks candidate locations by how well a single leak there explains the observed pressure residuals.',
    cannot:
      'Distinguish two candidates whose sensitivity columns point the same way. Two pipes sharing both ends are ' +
      'identical to any pressure sensor, however many there are and however long you average.',
    failsWhen:
      'Measured on a synthetic town with the leak planted at a known node: the exact node is ranked first in ' +
      '8 % of cases for a 2 l/s leak and 45 % for 20 l/s, with five sensors. The answer is an itinerary, not a pipe.',
  },
  'demand stress test': {
    does: 'Perturbs the demands by their own uncertainty and counts how often the ranking changes.',
    cannot:
      'Tell you whether the answer is RIGHT. A biased estimate does not move. This program was measured producing a ' +
      'ranking that was one node off and perfectly stable across four hundred draws.',
    failsWhen:
      'It is read alone. It has to be read beside the plausible set, which contains every candidate that fits within ' +
      'the sensor noise, and beside the benchmark, which measures accuracy against a known truth.',
  },
  'sensor placement': {
    does: 'Chooses positions greedily to maximise how distinguishable candidate leak signatures are, and reports the knee.',
    cannot: 'Claim optimality. Choosing k of n sensors is a subset selection problem and is intractable.',
    failsWhen:
      'The layout is tuned on a model that is wrong, or at one operating point. A layout optimised for the night ' +
      'state can be worse in the afternoon.',
  },
  calibration: {
    does: 'Fits roughness by group to observed pressures, and reports how many independent directions the data can see.',
    cannot:
      'Fit more parameters than the observations can distinguish. With a hundred and forty pipes and five sensors, ' +
      'individual roughness values are unidentifiable and any optimiser will still report a beautiful match.',
    failsWhen:
      'The identifiability line is ignored. Groups beyond the identifiable count are being fitted to noise and their ' +
      'values must not be reported as calibrated.',
  },
  'step detection': {
    does: 'Finds a persistent shift in inlet flow using a seasonal baseline and CUSUM, and estimates when it began.',
    cannot: 'See a leak that grows slowly, because a baseline built from recent history absorbs it.',
    failsWhen:
      'Background leakage creeps up over months. That is what the night-flow trend is for, and the two are reported ' +
      'together for that reason.',
  },
  'INP import': {
    does: 'Reads the format every utility model is already in, converting all units from the single flow-unit setting.',
    cannot: 'Model everything an INP file can contain. Rules, quality, reactions and energy are not applied.',
    failsWhen:
      'A section is silently dropped. It is not: every ignored section, unknown section and unparsed line is returned ' +
      'with its line number, because a confident result from a partially read model looks exactly like a right one.',
  },
};

/** One paragraph, for a report header. */
export function shortLimits() {
  return (
    'This program computes hydraulics exactly and inverts them approximately. The forward direction is checked ' +
    'against conservation laws and a published benchmark; the inverse direction is measured against planted leaks ' +
    'and is right about the exact pipe less than half the time. Every output that depends on the inverse carries ' +
    'the conditions under which it is wrong.'
  );
}
