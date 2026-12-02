export const MAX_EXPRESSION_LENGTH = 256;
const MAX_EXPONENT = 1000;
const MAGNITUDE_LIMIT = 10n ** BigInt(MAX_EXPONENT);
const SIGNIFICANT_DIGITS = 16;

class CalculatorError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function absolute(value) {
  return value < 0n ? -value : value;
}

function fraction(numerator, denominator = 1n) {
  if (denominator === 0n) throw new CalculatorError("divideByZero");

  let a = absolute(numerator);
  let b = absolute(denominator);
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  if (denominator < 0n) a = -a;
  numerator /= a;
  denominator /= a;
  if (absolute(numerator) > MAGNITUDE_LIMIT || denominator > MAGNITUDE_LIMIT) {
    throw new CalculatorError("outOfRange");
  }
  return { numerator, denominator };
}

function decimal(token) {
  const [coefficient, exponent = "0"] = token.toLowerCase().split("e");
  const [whole, places = ""] = coefficient.split(".");
  const scale = Number(exponent) - places.length;
  if (Math.abs(scale) > MAX_EXPONENT) throw new CalculatorError("outOfRange");

  const digits = BigInt(whole + places);
  if (scale >= 0) return fraction(digits * 10n ** BigInt(scale));
  return fraction(digits, 10n ** BigInt(-scale));
}

function combine(left, operator, right) {
  const { numerator: a, denominator: b } = left;
  const { numerator: c, denominator: d } = right;
  switch (operator) {
    case "+": return fraction(a * d + c * b, b * d);
    case "-": return fraction(a * d - c * b, b * d);
    case "*": return fraction(a * c, b * d);
    case "/": return fraction(a * d, b * c);
  }
}

function format({ numerator, denominator }) {
  if (numerator === 0n) return "0";
  const sign = numerator < 0n ? "-" : "";
  numerator = absolute(numerator);

  // Determine the decimal exponent without converting the fraction to a float.
  let exponent = String(numerator).length - String(denominator).length;
  const exponentPower = 10n ** BigInt(Math.abs(exponent));
  if (exponent < 0 ? numerator * exponentPower < denominator : numerator < denominator * exponentPower) {
    exponent--;
  }

  const shift = SIGNIFICANT_DIGITS - 1 - exponent;
  const power = 10n ** BigInt(Math.abs(shift));
  const scaledNumerator = shift >= 0 ? numerator * power : numerator;
  const scaledDenominator = shift < 0 ? denominator * power : denominator;
  const rounded = (2n * scaledNumerator + scaledDenominator) / (2n * scaledDenominator);
  const rawDigits = String(rounded);
  if (rawDigits.length > SIGNIFICANT_DIGITS) exponent++;
  const digits = rawDigits.replace(/0+$/, "");

  if (exponent < -6 || exponent >= SIGNIFICANT_DIGITS) {
    const mantissa = digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits;
    return sign + mantissa + "e" + exponent;
  }
  const point = exponent + 1;
  if (point <= 0) return sign + "0." + "0".repeat(-point) + digits;
  if (point >= digits.length) return sign + digits.padEnd(point, "0");
  return sign + digits.slice(0, point) + "." + digits.slice(point);
}

const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/iy;
const WHITESPACE = /\s*/y;
const PRECEDENCE = { "+": 1, "-": 1, "*": 2, "/": 2 };

export function calculate(expression) {
  if (expression.length > MAX_EXPRESSION_LENGTH) throw new CalculatorError("tooLong");
  const source = expression.replace(/×/g, "*").replace(/÷/g, "/").replace(/[−–]/g, "-");
  let position = 0;

  function peek() {
    WHITESPACE.lastIndex = position;
    position += WHITESPACE.exec(source)[0].length;
    return source[position];
  }

  function readOperand() {
    const next = peek();
    if (next === "+" || next === "-") {
      position++;
      const value = readOperand();
      return next === "-" ? { ...value, numerator: -value.numerator } : value;
    }

    let value;
    if (next === "(") {
      position++;
      value = readExpression(1);
      if (peek() !== ")") throw new CalculatorError("invalidExpression");
      position++;
    } else {
      NUMBER.lastIndex = position;
      const number = NUMBER.exec(source);
      if (!number) throw new CalculatorError("invalidExpression");
      position = NUMBER.lastIndex;
      value = decimal(number[0]);
    }

    while (peek() === "%") {
      position++;
      value = fraction(value.numerator, value.denominator * 100n);
    }
    return value;
  }

  function readExpression(minimumPrecedence) {
    let left = readOperand();
    for (let operator = peek(); PRECEDENCE[operator] >= minimumPrecedence; operator = peek()) {
      position++;
      left = combine(left, operator, readExpression(PRECEDENCE[operator] + 1));
    }
    return left;
  }

  const value = readExpression(1);
  if (peek() !== undefined) throw new CalculatorError("invalidExpression");
  return format(value);
}
