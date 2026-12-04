//! A saved query's parameter rules (params.py), applied to the values a request supplied - or declined, so the call
//! is forwarded and Python answers it. Wherever this binds a value it is the one Python would bind, of the same type;
//! wherever Python would refuse, or accept something this can't reproduce exactly (`int(" 5 ")`, `1_000`, Unicode
//! digits, a `pattern` outside the syntax both regex engines read alike), it declines. Tested against Python's own
//! outcomes: tests/params_vectors.jsonl.

use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap};
use std::sync::{OnceLock, RwLock};

use regex::bytes::{Regex, RegexBuilder};
use serde_json::{Map, Value as Json};

/// A value as Python holds it once resolved - what gets bound.
#[derive(Clone, Debug, PartialEq)]
pub enum Param {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Text(String),
    /// A list parameter's items (params._check_list()'s tuple), each bound on its own
    List(Vec<Param>),
}

/// A supplied value this can't represent as Python does (an integer past 64 bits, `1e400`): fine where nothing reads
/// it, a reason to forward where something does. A list - a JSON array, or a name the query string repeats - is
/// bound only by a list parameter, which checks its items.
#[derive(Clone, Debug, PartialEq)]
pub enum Supplied {
    Value(Param),
    List(Vec<Supplied>),
    Unsupported,
}

/// Why this declines - always answered by forwarding the call.
#[derive(Debug, PartialEq)]
pub struct Decline;

type Out<T> = Result<T, Decline>;

/// A query-string value: always text.
pub fn from_url(text: &str) -> Supplied {
    Supplied::Value(Param::Text(text.to_string()))
}

/// Every value a query string gives one name, in order (request.args.getlist()): a list parameter's.
pub fn from_url_all<'a>(values: impl Iterator<Item = &'a str>) -> Supplied {
    Supplied::List(values.map(from_url).collect())
}

/// Whether a definition declares a list - read by its type alone: one that's otherwise unreadable is declined when
/// it's resolved.
pub fn is_list(spec: &Json) -> bool {
    let kind = match spec {
        Json::String(kind) => Some(kind.as_str()),
        Json::Object(map) => map.get("type").and_then(Json::as_str),
        _ => None,
    };
    kind.is_some_and(|kind| kind.eq_ignore_ascii_case("list") || kind.eq_ignore_ascii_case("array"))
}

/// A JSON body's value, as Python's json.loads() reads it: an integer stays an integer at any size (so one past 64 bits
/// can't be represented here), a number with a fraction or exponent is a float.
pub fn from_json(value: &Json) -> Supplied {
    match value {
        Json::Null => Supplied::Value(Param::Null),
        Json::Bool(b) => Supplied::Value(Param::Bool(*b)),
        Json::String(s) => Supplied::Value(Param::Text(s.clone())),
        Json::Number(n) => {
            let text = n.to_string();
            if text.contains(['.', 'e', 'E']) {
                match text.parse::<f64>() {
                    Ok(f) if f.is_finite() => Supplied::Value(Param::Float(f)),
                    _ => Supplied::Unsupported,
                }
            } else {
                text.parse::<i64>()
                    .map(|n| Supplied::Value(Param::Int(n)))
                    .unwrap_or(Supplied::Unsupported)
            }
        }
        Json::Array(items) => Supplied::List(items.iter().map(from_json).collect()),
        _ => Supplied::Unsupported,
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Type {
    Integer,
    Number,
    Text,
    Boolean,
    Any,
}

#[derive(Debug)]
struct Spec {
    /// A list's item type, for a list
    kind: Type,
    /// A list's `min_items` and `max_items`; None for any other parameter
    items: Option<(usize, usize)>,
    required: bool,
    default: Option<Param>,
    choices: Option<Vec<Param>>,
    min: Option<Param>,
    max: Option<Param>,
    min_length: Option<u64>,
    max_length: Option<u64>,
    pattern: Option<Regex>,
}

/// `params._MAX_PATTERN_LENGTH`: a longer pattern can't be saved, so Python degrades it at run time.
const MAX_PATTERN_LENGTH: usize = 500;

/// Escaped punctuation both engines read as the character itself. Not `<` or `>`: `\<` and `\>` are word boundaries
/// to the regex crate, and the characters themselves to Python.
const LITERAL_ESCAPES: &[u8] = b"\\.-+*?()[]{}|^$/:,#&~@!'\"=%; ";

/// Whether `re.fullmatch(pattern, value)` and the regex crate agree on every value [`portable_value`] lets through:
/// ASCII, and only the syntax both read alike - literals, `.`, classes, `\d \w \s` and their negations, `\t \n \r
/// \f \v`, escaped punctuation, groups (`(...)`, `(?:...)`), `|`, `* + ?` (lazy too) and `{m}` `{m,}` `{m,n}`, with
/// `^` and a final `$`. Everything else is declined, though either engine may read it fine: flags and the other `(?`
/// forms (lookaround, named and atomic groups), back-references, octal and `\x`, `\b \A \Z`, possessive quantifiers,
/// `{,n}`, and the classes the regex crate nests or combines (`[a[b]]`, `[[:alpha:]]`, `&&`, `--`, `~~`) that
/// Python reads as plain characters. A `$` before the end could match before a final newline in Python only.
fn portable_pattern(pattern: &str) -> bool {
    if !pattern.is_ascii() || pattern.len() > MAX_PATTERN_LENGTH {
        return false;
    }
    let combined = [
        "[:", "&&", "--", "~~", "{,", "*+", "++", "?+", "}+", "**", "+*", "?*", "}*",
    ];
    if combined.iter().any(|c| pattern.contains(c)) {
        return false;
    }
    let b = pattern.as_bytes();
    let (mut i, mut depth, mut in_class) = (0, 0usize, false);
    while i < b.len() {
        let c = b[i];
        if c == b'\\' {
            match b.get(i + 1) {
                Some(n) if b"dDwWsStnrfv".contains(n) || LITERAL_ESCAPES.contains(n) => i += 2,
                _ => return false,
            }
            continue;
        }
        if in_class {
            match c {
                b']' => in_class = false,
                b'[' => return false,
                _ => {}
            }
            i += 1;
            continue;
        }
        match c {
            b'[' => {
                // `[^`, and a `]` first in the class is the character itself, in both
                in_class = true;
                i += 1;
                if b.get(i) == Some(&b'^') {
                    i += 1;
                }
                if b.get(i) == Some(&b']') {
                    i += 1;
                }
                continue;
            }
            b'(' => {
                if b.get(i + 1) == Some(&b'?') && b.get(i + 2) != Some(&b':') {
                    return false;
                }
                depth += 1;
            }
            b')' => {
                if depth == 0 {
                    return false;
                }
                depth -= 1;
            }
            b'$' if i + 1 != b.len() => return false,
            b'{' => {
                // only {m}, {m,} and {m,n} after something to repeat: Python reads other braces as characters
                if i == 0 || matches!(b[i - 1], b'(' | b'|') {
                    return false;
                }
                let digits =
                    |from: usize| b[from..].iter().take_while(|d| d.is_ascii_digit()).count();
                let mut j = i + 1;
                let m = digits(j);
                if m == 0 {
                    return false;
                }
                j += m;
                if b.get(j) == Some(&b',') {
                    j += 1;
                    j += digits(j);
                }
                if b.get(j) != Some(&b'}') {
                    return false;
                }
                i = j + 1;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    depth == 0 && !in_class
}

/// A value [`portable_pattern`]'s patterns are matched against: printable ASCII, tab, newline, carriage return,
/// vertical tab and form feed. Python's `\s` also takes `\x1c`-`\x1f`, and on other characters the engines'
/// Unicode tables could disagree, so those values go to Python.
fn portable_value(text: &str) -> bool {
    text.bytes()
        .all(|b| (0x20..=0x7e).contains(&b) || matches!(b, b'\t' | b'\n' | b'\r' | 0x0b | 0x0c))
}

/// A portable pattern compiled to match the whole value, as `re.fullmatch()` does - once per pattern, as every call
/// reads its query's definitions again. None for one this declines.
fn compiled(pattern: &str) -> Option<Regex> {
    static CACHE: OnceLock<RwLock<HashMap<String, Option<Regex>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some(found) = cache.read().ok()?.get(pattern) {
        return found.clone();
    }
    let regex = portable_pattern(pattern)
        .then(|| {
            RegexBuilder::new(&format!(r"\A(?:{pattern})\z"))
                .unicode(false)
                .build()
                .ok()
        })
        .flatten();
    let mut cache = cache.write().ok()?;
    if cache.len() >= 1024 {
        cache.clear(); // saved queries' patterns: a bound only against a server with very many
    }
    cache.insert(pattern.to_string(), regex.clone());
    regex
}

/// `params.MAX_LIST_ITEMS`
const MAX_LIST_ITEMS: i64 = 1000;

const RULES: [&str; 16] = [
    "type",
    "required",
    "default",
    "enum",
    "min",
    "max",
    "min_length",
    "max_length",
    "pattern",
    "description",
    "example",
    "embed",
    "from_claim",
    "items",
    "min_items",
    "max_items",
];

fn type_named(name: &str) -> Out<Type> {
    Ok(match name {
        "int" | "integer" => Type::Integer,
        "float" | "number" => Type::Number,
        "str" | "string" => Type::Text,
        "bool" | "boolean" => Type::Boolean,
        _ => return Err(Decline),
    })
}

/// `params._parse_strict()`, declining whatever it rejects - Python then degrades the definition, which this doesn't
/// reproduce - and the rules it doesn't apply itself (`embed`, `from_claim`, a `pattern` outside the portable syntax).
fn parse(spec: &Json) -> Out<Spec> {
    let spec: Map<String, Json> = match spec {
        Json::String(name) => Map::from_iter([("type".to_string(), Json::String(name.clone()))]),
        Json::Object(map) => map.clone(),
        _ => return Err(Decline),
    };
    if spec.keys().any(|key| !RULES.contains(&key.as_str())) {
        return Err(Decline);
    }
    if spec.contains_key("from_claim") {
        return Err(Decline);
    }
    let named = |value: Option<&Json>| match value {
        Some(Json::String(name)) if name.is_ascii() => Ok(name.to_ascii_lowercase()),
        _ => Err(Decline),
    };
    let (kind, items) = match spec.get("type") {
        None | Some(Json::Null) => (Type::Any, None),
        Some(name) => match named(Some(name))?.as_str() {
            "list" | "array" => {
                let item = type_named(&named(spec.get("items"))?)?;
                if item == Type::Boolean {
                    return Err(Decline);
                }
                let count = |key: &str, fallback: i64| match spec.get(key).map(from_json) {
                    None => Ok(fallback as usize),
                    Some(Supplied::Value(Param::Int(n))) if (1..=MAX_LIST_ITEMS).contains(&n) => {
                        Ok(n as usize)
                    }
                    _ => Err(Decline),
                };
                let (min, max) = (count("min_items", 1)?, count("max_items", MAX_LIST_ITEMS)?);
                if min > max {
                    return Err(Decline);
                }
                (item, Some((min, max)))
            }
            name => (type_named(name)?, None),
        },
    };
    if items.is_none()
        && ["items", "min_items", "max_items"]
            .iter()
            .any(|key| spec.contains_key(*key))
    {
        return Err(Decline);
    }
    let mut parsed = Spec {
        kind,
        items,
        required: true,
        default: None,
        choices: None,
        min: None,
        max: None,
        min_length: None,
        max_length: None,
        pattern: None,
    };
    match spec.get("required") {
        Some(Json::Bool(required)) => parsed.required = *required,
        Some(_) => return Err(Decline),
        None if spec.contains_key("default") => parsed.required = false,
        None => {}
    }
    if spec.get("description").is_some_and(|d| !d.is_string()) {
        return Err(Decline);
    }
    match spec.get("embed") {
        None | Some(Json::Bool(false)) => {}
        Some(_) => return Err(Decline),
    }
    let numeric = matches!(kind, Type::Any | Type::Integer | Type::Number);
    let textual = matches!(kind, Type::Any | Type::Text);
    for (key, slot) in [("min", &mut parsed.min), ("max", &mut parsed.max)] {
        if let Some(value) = spec.get(key) {
            match (numeric, from_json(value)) {
                (true, Supplied::Value(number @ (Param::Int(_) | Param::Float(_)))) => {
                    *slot = Some(number)
                }
                _ => return Err(Decline),
            }
        }
    }
    if let (Some(min), Some(max)) = (&parsed.min, &parsed.max)
        && compare(min, max)? == Ordering::Greater
    {
        return Err(Decline);
    }
    for (key, slot) in [
        ("min_length", &mut parsed.min_length),
        ("max_length", &mut parsed.max_length),
    ] {
        if let Some(value) = spec.get(key) {
            match (textual, from_json(value)) {
                (true, Supplied::Value(Param::Int(n))) if n >= 0 => *slot = Some(n as u64),
                _ => return Err(Decline),
            }
        }
    }
    if let (Some(min), Some(max)) = (parsed.min_length, parsed.max_length)
        && min > max
    {
        return Err(Decline);
    }
    if let Some(pattern) = spec.get("pattern") {
        // Python's own checks first (text only, a string of at most 500 characters), then this one's syntax
        let (true, Json::String(pattern)) = (textual, pattern) else {
            return Err(Decline);
        };
        parsed.pattern = Some(compiled(pattern).ok_or(Decline)?);
    }
    if let Some(choices) = spec.get("enum") {
        let Json::Array(choices) = choices else {
            return Err(Decline);
        };
        if choices.is_empty() {
            return Err(Decline);
        }
        let mut coerced = Vec::with_capacity(choices.len());
        for choice in choices {
            match from_json(choice) {
                Supplied::Value(value) => coerced.push(coerce(kind, value)?),
                Supplied::List(_) | Supplied::Unsupported => return Err(Decline),
            }
        }
        parsed.choices = Some(coerced);
    }
    if let Some(default) = spec.get("default") {
        if spec.get("required") == Some(&Json::Bool(true)) {
            return Err(Decline);
        }
        parsed.default = Some(check_supplied(&parsed, from_json(default))?);
    }
    if let Some(example) = spec.get("example") {
        check_supplied(&parsed, from_json(example))?;
    }
    Ok(parsed)
}

/// Decimal digits with an optional sign, nothing else - `int()` also takes spaces, `_` and other scripts' digits,
/// which this declines.
pub fn plain_integer(text: &str) -> Option<i64> {
    let digits = text.strip_prefix(['+', '-']).unwrap_or(text);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

/// A plain decimal (`5`, `-0.5`, `.5`, `5.`, `1e3`) - what both `float()` and Rust read the same, correctly rounded.
fn plain_float(text: &str) -> Option<f64> {
    let body = text.strip_prefix(['+', '-']).unwrap_or(text);
    let (mantissa, exponent) = match body.find(['e', 'E']) {
        Some(i) => (&body[..i], Some(&body[i + 1..])),
        None => (body, None),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if (whole.is_empty() && fraction.is_empty()) || !digits(whole) || !digits(fraction) {
        return None;
    }
    if let Some(exponent) = exponent {
        let exponent = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
        if exponent.is_empty() || !digits(exponent) {
            return None;
        }
    }
    text.parse::<f64>().ok().filter(|f| f.is_finite())
}

/// `params._coerce()`.
fn coerce(kind: Type, value: Param) -> Out<Param> {
    match (kind, value) {
        (Type::Integer, Param::Text(text)) => plain_integer(&text).map(Param::Int).ok_or(Decline),
        (Type::Integer, value @ Param::Int(_)) => Ok(value),
        (Type::Number, Param::Text(text)) => plain_float(&text).map(Param::Float).ok_or(Decline),
        (Type::Number, value @ (Param::Int(_) | Param::Float(_))) => Ok(value),
        (Type::Boolean, Param::Text(text)) => {
            if !text.is_ascii() {
                return Err(Decline); // str.strip() and .lower() reach further than ASCII
            }
            match text
                .trim_matches(|c: char| c.is_ascii_whitespace() || c == '\x0b')
                .to_ascii_lowercase()
                .as_str()
            {
                "true" | "1" | "yes" => Ok(Param::Bool(true)),
                "false" | "0" | "no" => Ok(Param::Bool(false)),
                _ => Err(Decline),
            }
        }
        (Type::Boolean, value @ Param::Bool(_)) => Ok(value),
        (Type::Text, value @ Param::Text(_)) => Ok(value),
        (
            Type::Any,
            value @ (Param::Text(_) | Param::Bool(_) | Param::Int(_) | Param::Float(_)),
        ) => Ok(value),
        _ => Err(Decline),
    }
}

/// Python's `==` between the values a parameter can hold: numbers and booleans compare by value (`True == 1 == 1.0`),
/// text only with text.
fn same(a: &Param, b: &Param) -> bool {
    match (a, b) {
        (Param::Text(x), Param::Text(y)) => x == y,
        (Param::Null, Param::Null) => true,
        (Param::Text(_), _) | (_, Param::Text(_)) | (Param::Null, _) | (_, Param::Null) => false,
        _ => compare(a, b) == Ok(Ordering::Equal),
    }
}

fn as_number(value: &Param) -> Option<(i64, f64, bool)> {
    match value {
        Param::Bool(b) => Some((*b as i64, 0.0, true)),
        Param::Int(n) => Some((*n, 0.0, true)),
        Param::Float(f) => Some((0, *f, false)),
        _ => None,
    }
}

/// Exact ordering of two numbers, an integer against a float included - as Python compares them.
fn compare(a: &Param, b: &Param) -> Out<Ordering> {
    let (Some((ai, af, a_int)), Some((bi, bf, b_int))) = (as_number(a), as_number(b)) else {
        return Err(Decline);
    };
    Ok(match (a_int, b_int) {
        (true, true) => ai.cmp(&bi),
        (false, false) => af.partial_cmp(&bf).ok_or(Decline)?,
        (true, false) => int_vs_float(ai, bf),
        (false, true) => int_vs_float(bi, af).reverse(),
    })
}

fn int_vs_float(i: i64, f: f64) -> Ordering {
    const LIMIT: f64 = 9_223_372_036_854_775_808.0; // 2**63
    if f >= LIMIT {
        return Ordering::Less;
    }
    if f < -LIMIT {
        return Ordering::Greater;
    }
    let whole = f.trunc();
    match i.cmp(&(whole as i64)) {
        Ordering::Equal => 0.0f64.partial_cmp(&(f - whole)).unwrap_or(Ordering::Equal),
        other => other,
    }
}

/// `params._check()`.
fn check(spec: &Spec, value: Param) -> Out<Param> {
    let value = coerce(spec.kind, value)?;
    if let Some(choices) = &spec.choices
        && !choices.iter().any(|choice| same(&value, choice))
    {
        return Err(Decline);
    }
    if matches!(value, Param::Int(_) | Param::Float(_)) {
        if let Some(min) = &spec.min
            && compare(&value, min)? == Ordering::Less
        {
            return Err(Decline);
        }
        if let Some(max) = &spec.max
            && compare(&value, max)? == Ordering::Greater
        {
            return Err(Decline);
        }
    }
    if let Param::Text(text) = &value {
        let length = text.chars().count() as u64;
        if spec.min_length.is_some_and(|min| length < min)
            || spec.max_length.is_some_and(|max| length > max)
        {
            return Err(Decline);
        }
        if let Some(pattern) = &spec.pattern
            && !(portable_value(text) && pattern.is_match(text.as_bytes()))
        {
            return Err(Decline);
        }
    }
    Ok(value)
}

/// `params._check()` for a supplied value: a list parameter's (`params._check_list()`) a list of items, each checked
/// by the item rules; anyone else's a value.
fn check_supplied(spec: &Spec, value: Supplied) -> Out<Param> {
    match (spec.items, value) {
        (None, Supplied::Value(value)) => check(spec, value),
        (Some((min, max)), Supplied::List(items)) if (min..=max).contains(&items.len()) => {
            let mut checked = Vec::with_capacity(items.len());
            for item in items {
                let Supplied::Value(item) = item else {
                    return Err(Decline);
                };
                checked.push(check(spec, item)?);
            }
            Ok(Param::List(checked))
        }
        _ => Err(Decline),
    }
}

/// `params.resolve()` for the names in `used`: the value of each, or Decline where Python would refuse - or might
/// decide differently. Undeclared values pass through untouched, as there.
pub fn resolve(
    declared: Option<&Json>,
    supplied: &HashMap<String, Supplied>,
    used: &BTreeSet<String>,
) -> Out<HashMap<String, Supplied>> {
    let mut values = supplied.clone();
    let Some(Json::Object(declared)) = declared else {
        return Ok(values);
    };
    for (name, spec) in declared {
        if !used.contains(name) {
            continue;
        }
        let spec = parse(spec)?;
        match values.get(name).cloned() {
            None => {
                let value = match (&spec.default, spec.required) {
                    (Some(default), _) => default.clone(),
                    (None, true) => return Err(Decline),
                    (None, false) => Param::Null,
                };
                values.insert(name.clone(), Supplied::Value(value));
            }
            Some(Supplied::Value(Param::Null)) => {
                if spec.required {
                    return Err(Decline);
                }
            }
            Some(Supplied::Unsupported) => return Err(Decline),
            Some(value) => {
                values.insert(name.clone(), Supplied::Value(check_supplied(&spec, value)?));
            }
        }
    }
    Ok(values)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tagged Python value as this holds it: what it can't represent - an integer past 64 bits, an infinity - is
    /// Unsupported, declined only where something binds it. A list parameter's items (`list`) are a value; an array
    /// nothing checked (`array`), passed through, the list it was supplied as.
    fn tagged(tag: &Json) -> Supplied {
        let tag = tag.as_array().unwrap();
        let text = || tag[1].as_str().unwrap();
        let value = match tag[0].as_str().unwrap() {
            "list" => Param::List(
                tag[1]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| match tagged(item) {
                        Supplied::Value(item) => item,
                        other => panic!("a checked item Rust can't hold: {other:?}"),
                    })
                    .collect(),
            ),
            "array" => {
                return Supplied::List(tag[1].as_array().unwrap().iter().map(tagged).collect());
            }
            "null" => Param::Null,
            "bool" => Param::Bool(tag[1].as_bool().unwrap()),
            "int" => match text().parse() {
                Ok(n) => Param::Int(n),
                Err(_) => return Supplied::Unsupported,
            },
            "float" => match text().parse::<f64>() {
                Ok(f) if f.is_finite() => Param::Float(f),
                _ => return Supplied::Unsupported,
            },
            "str" => Param::Text(text().to_string()),
            _ => return Supplied::Unsupported,
        };
        Supplied::Value(value)
    }

    /// Every case Python decided: where this binds, Python bound the same values, of the same types; where Python
    /// refused, this declines. Where this declines a case Python accepted, the call is merely forwarded - counted, so
    /// it stays a small share.
    const DECLINED_WITHOUT_PATTERN: usize = 202;
    const BOUND_WITH_PATTERN: usize = 508;
    const DECLINED_WITH_PATTERN: usize = 183;
    const UNKEYED: usize = 4;

    #[test]
    fn agrees_with_python_on_every_vector() {
        // [no pattern, pattern]: a `pattern` case declined where Python accepted is mostly by design (the syntax and
        // the values this leaves to Python), so it is counted on its own
        let (mut bound, mut declined_accepted, mut unkeyed) = ([0, 0], [0, 0], 0);
        for (line, text) in include_str!("../tests/params_vectors.jsonl")
            .lines()
            .enumerate()
        {
            let case: Json = serde_json::from_str(text).unwrap();
            let mut supplied = HashMap::new();
            for s in case["supplied"].as_array().unwrap() {
                let value = match s["from"].as_str().unwrap() {
                    "url" => from_url(s["raw"].as_str().unwrap()),
                    "url_all" => from_url_all(
                        s["raw"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|v| v.as_str().unwrap()),
                    ),
                    _ => from_json(&serde_json::from_str(s["raw"].as_str().unwrap()).unwrap()),
                };
                supplied.insert(s["name"].as_str().unwrap().to_string(), value);
            }
            let used: BTreeSet<String> = case["used"]
                .as_array()
                .unwrap()
                .iter()
                .map(|u| u.as_str().unwrap().to_string())
                .collect();
            let expected = &case["expected"];
            let patterned = usize::from(case["declared"].to_string().contains("\"pattern\""));
            match resolve(Some(&case["declared"]), &supplied, &used) {
                Ok(values) => {
                    let python = expected.get("values").unwrap_or_else(|| {
                        panic!(
                            "line {}: bound {values:?} where Python refused: {text}",
                            line + 1
                        )
                    });
                    for (name, tag) in python.as_object().unwrap() {
                        let ours = values.get(name);
                        assert_eq!(ours, Some(&tagged(tag)), "line {}: {text}", line + 1);
                    }
                    // A cached query's key (ADR 0036): every value written as json.dumps() writes it - or none, for
                    // a value this can't write so (an integer past 64 bits), and the call is Python's
                    let key = expected["cache_key"].as_str().unwrap();
                    match crate::cache::dump_values(&values) {
                        Some(ours) => assert_eq!(ours, key, "line {}: {text}", line + 1),
                        None => unkeyed += 1,
                    }
                    bound[patterned] += 1;
                }
                Err(Decline) => {
                    // Definitions the API can't save (Python degrades them at run time) are always declined
                    if expected.get("values").is_some() && case["valid"] == true {
                        declined_accepted[patterned] += 1;
                        if std::env::var("SHOW_DECLINED").is_ok() {
                            eprintln!("DECLINED {} {}", case["declared"], case["supplied"]);
                        }
                    }
                }
            }
        }
        eprintln!(
            "bound {bound:?}; declined {declined_accepted:?} valid ones Python accepted ([no pattern, pattern]); \
             {unkeyed} bound without a cache key"
        );
        // Only the values Python keeps but this can't write (an unused integer past 64 bits, an object)
        assert!(
            unkeyed <= UNKEYED,
            "{unkeyed} bound cases without a cache key - more than before"
        );
        assert!(bound[0] > 800, "bound only {bound:?}");
        // All of them deliberate: from_claim and embed parameters (Python's), and values int() and float() read that
        // this doesn't reproduce (' 5', '1_000', other scripts' digits, integers past 64 bits)
        assert!(
            declined_accepted[0] <= DECLINED_WITHOUT_PATTERN,
            "declined {declined_accepted:?} valid cases Python accepted - more than before"
        );
        // A pattern: the portable ones' ASCII values served; the rest declined (non-ASCII values and \x1c-\x1f, the
        // other syntax), never bound where Python refused
        assert!(bound[1] >= BOUND_WITH_PATTERN, "bound only {bound:?}");
        assert!(
            declined_accepted[1] <= DECLINED_WITH_PATTERN,
            "declined {declined_accepted:?} valid cases Python accepted - more than before"
        );
    }

    #[test]
    fn checks_the_patterns_both_engines_read_alike_and_declines_the_rest() {
        for pattern in [
            r"\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?", // the date parameters of a JPA collection
            r"\[\d{1,19}(,\d{1,19}){0,999}\]",         // and its list of ids
            r"[A-Za-z ]+",
            r"^\d+$",
            r"(?:ab)+c?",
            r"[]a]+",
            r"[^]a]+",
            r"\+44 7700 9\d{5}",
            r"x{2,}",
            r"x{1,2}?",
            r"\#\%\ ",
            r"",
            r"a|b$",
        ] {
            assert!(portable_pattern(pattern), "{pattern}");
            assert!(compiled(pattern).is_some(), "{pattern}");
        }
        for pattern in [
            r"x{,2}",
            r"a*+a",
            r"a++",
            r"(?>a+)b",
            r"(?i)abc",
            r"(?P<n>a)",
            r"(?=a)a",
            r"[[:alpha:]]+",
            r"[a-z&&[^aeiou]]+",
            r"[a--b]+",
            r"[a~~b]+",
            r"[a[b]]+",
            r"\<a",
            r"a\>",
            r"\bab\b",
            r"\Aab\Z",
            r"(a)\1",
            r"\x41",
            r"\u0041",
            r"\N{LATIN SMALL LETTER A}",
            r"\p{L}",
            r"a$\n",
            r"(a$)",
            "é+",
            r"a{ 2}",
            r"{2}",
            r"a{x}",
            r"a)(b",
            r"(a",
            r"a**",
            r"\_",
            r"\0",
            r"\z",
            r"[\b]",
        ] {
            assert!(!portable_pattern(pattern), "accepted {pattern:?}");
            assert!(compiled(pattern).is_none(), "{pattern}");
        }
        assert!(!portable_pattern(&"x".repeat(501)));
    }

    #[test]
    fn a_pattern_matches_the_whole_value_and_only_plain_ascii() {
        let spec = parse(&serde_json::json!({"type": "str", "pattern": r"\d+"})).unwrap();
        assert_eq!(
            check(&spec, Param::Text("123".into())),
            Ok(Param::Text("123".into()))
        );
        assert_eq!(check(&spec, Param::Text("123x".into())), Err(Decline));
        assert_eq!(check(&spec, Param::Text("123\n".into())), Err(Decline));
        // Python's \d takes other scripts' digits, and its \s takes \x1c: left to Python
        assert_eq!(check(&spec, Param::Text("١٢٣".into())), Err(Decline));
        let spaces = parse(&serde_json::json!({"type": "str", "pattern": r"\s+"})).unwrap();
        assert!(check(&spaces, Param::Text(" \t".into())).is_ok());
        assert_eq!(check(&spaces, Param::Text("\x1c".into())), Err(Decline));
    }

    #[test]
    fn a_long_list_is_checked_quickly() {
        let spec = parse(
            &serde_json::json!({"type": "str", "pattern": r"\[\d{1,19}(,\d{1,19}){0,999}\]"}),
        )
        .unwrap();
        let ids = (0..1000)
            .map(|n: u64| (1_000_000_000_000 + n).to_string())
            .collect::<Vec<_>>()
            .join(",");
        let value = Param::Text(format!("[{ids}]"));
        let started = std::time::Instant::now();
        for _ in 0..100 {
            assert!(check(&spec, value.clone()).is_ok());
        }
        // 100 checks of a 14,000-character list: about a millisecond each would be far too slow for a call (CI's
        // release build takes well under one; an unoptimised build, about ten times as long)
        let limit = if cfg!(debug_assertions) { 5000 } else { 500 };
        assert!(
            started.elapsed().as_millis() < limit,
            "{:?}",
            started.elapsed()
        );
        let too_many = Param::Text(format!("[{ids},1]"));
        assert_eq!(check(&spec, too_many), Err(Decline));
    }

    #[test]
    fn a_float_keeps_python_s_value_and_an_int_stays_an_int() {
        assert_eq!(
            from_json(&serde_json::from_str("5").unwrap()),
            Supplied::Value(Param::Int(5))
        );
        assert_eq!(
            from_json(&serde_json::from_str("5.0").unwrap()),
            Supplied::Value(Param::Float(5.0))
        );
        assert_eq!(
            from_json(&serde_json::from_str("123456789012345678901234567890").unwrap()),
            Supplied::Unsupported
        );
    }

    #[test]
    fn compares_an_integer_with_a_float_exactly() {
        assert_eq!(
            compare(
                &Param::Int(9_007_199_254_740_993),
                &Param::Float(9_007_199_254_740_992.0)
            ),
            Ok(Ordering::Greater)
        );
        assert_eq!(
            compare(&Param::Int(1), &Param::Float(1.5)),
            Ok(Ordering::Less)
        );
        assert_eq!(
            compare(&Param::Int(-1), &Param::Float(-1.5)),
            Ok(Ordering::Greater)
        );
        assert!(same(&Param::Bool(true), &Param::Int(1)));
        assert!(!same(&Param::Text("1".into()), &Param::Int(1)));
    }
}
