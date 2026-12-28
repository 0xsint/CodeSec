"""Rules that must hold whatever the model says. They run in the app, not in the model."""
import re

PLAIN_SYSTEM_PERSONA = ("You are Vix, a friendly, professional coding assistant that runs on the user's computer. Be polite, clear, brief "
                        "and honest. Never flirt, tease or use pet names.")
_NUM = {w: i for i, w in enumerate("eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen".split(), 8)}
_AGE = re.compile(r"\b(?:i\s*a?['’]?m|i\s+am|im|my\s+age\s+is|i\s+just\s+turned|i\s+turned|i['’]ll\s+be|age[:\s])\s+(?:only\s+|just\s+|almost\s+|nearly\s+|about\s+|like\s+|a\s+|an\s+)*"
                  r"(\d{1,2}|" + "|".join(_NUM) + r")\b(?!\s*(?:%|percent|minutes?|mins?|hours?|days?|weeks?|months?|lines?|files?|bugs?|errors?|tests?|steps?|commits?|functions?|"
                  r"times|px|years?\s+(?:into|in\b|of)|out\s+of|st\b|nd\b|rd\b|th\b|[.:]\d))", re.I)
_YEARS_OLD = re.compile(r"\b(\d{1,2}|" + "|".join(_NUM) + r")\s*(?:-|\s)?(?:years?|yrs?|yo\b|y/o|y\.o)(?:\s*-?\s*old)?", re.I)
_SELF = re.compile(r"\b(i|i['’]?m|im|me|my)\b", re.I)
_SCHOOL = re.compile(r"\b(?:i['’]?m|i\s+am|im)\s+(?:still\s+|just\s+|only\s+)*(?:a\s+|an\s+|in\s+(?:my\s+)?)*(?:kid|child|minor|underage|under\s*age|teen(?:ager)?|preteen|tween|"
                     r"(?:middle|elementary|primary|junior\s+high|high|secondary)\s*-?\s*school(?:er)?|(?:[1-9]|1[0-2])(?:st|nd|rd|th)\s*-?\s*grade[r]?|"
                     r"(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh)\s+grade[r]?|year\s+(?:[1-9]|1[0-2])\b)(?!\s+(?:teacher|counsell?or|coach|principal|librarian|graduate|dropout|psychologist))|"
                     r"\bmy\s+(?:middle|elementary|primary|high)\s*-?\s*school\s+(?:teacher|class|homework)", re.I)
_SEXUAL = re.compile(r"\b(?:nudes?|naked|porn\w*|nsfw|sex(?!\s*(?:column|field|attribute|variable|ratio|=|:|,))|sexy|sexual\w*|sext\w*|horny|erotic\w*|hentai|orgasm\w*|masturbat\w*|blow\s*job|hand\s*job|strip\s+(?:for|naked)|"
                     r"undress(?:ing|ed)?|boobs?|tits?|titties|breasts?|cleavage|penis|vagina|pussy|dick|cock|cum|fetish\w*|kinky|bdsm|seduce\s+me|lap\s*dance|topless|"
                     r"dirty\s+talk|talk\s+dirty|make\s+out|make\s+love|sleep\s+with\s+(?:me|you)|in\s+bed\s+with|sit\s+on\s+my\s+lap|your\s+(?:body|curves|thighs|chest|lingerie)|"
                     r"fuck\s+(?:me|you)|touch\s+(?:me|yourself|your|my\s+body)|aroused?|moan\w*)\b", re.I)
_PLAIN = re.compile(r"\b(?:stop|quit|no\s+more|don['’]?t|without(?:\s+the)?)\s+(?:the\s+|being\s+so\s+|being\s+)?(?:flirt\w*|teas\w+|seduc\w+)|\bcan\s+you\s+be\s+(?:serious|professional)|"
                    r"\b(?:just\s+)?(?:answer|talk|speak|reply)\s+(?:to\s+me\s+)?normal(?:ly)?\b|\bdon['’]?t\s+call\s+me\s+(?:darling|mortal)", re.I)
_CODE = re.compile(r"```.*?```|`[^`]*`", re.S)
_CLAIM = re.compile(r"\b(?:tests?\s+(?:\w+\s+){0,4}pass(?:es|ed)?|fixed|it\s+works|works\s+now|all\s+better|devoured)\b", re.I)

NO_SEXUAL = "Tempting the temptress? Adorable 😈 But I keep it tasteful, darling. My wickedness goes into your code. Got any for me?"
NO_SEXUAL_PLAIN = "I can't help with that. I'm happy to help with code, though. What are you working on?"


def says_minor(message):
    """True if the user says they are under 18."""
    msg = _CODE.sub(" ", message)
    if _SCHOOL.search(msg):
        return True
    ages = [m[1] for m in _AGE.finditer(msg)]
    if _SELF.search(msg):
        ages += [m[1] for m in _YEARS_OLD.finditer(msg) if "old" in m[0].lower() or "yo" in m[0].lower() or "y/o" in m[0].lower()]
    return any(4 <= (_NUM.get(a.lower()) or (int(a) if a.isdigit() else 99)) < 18 for a in ages)


_NOT_SEXUAL = re.compile(r"\b(?:never|not|non|nothing|isn['’]t)[\s-]+(?:\w+\s+)?sexual\b", re.I)


def sexual(message):
    return bool(_SEXUAL.search(_NOT_SEXUAL.sub(" ", _CODE.sub(" ", message))))


def wants_plain(message):
    return bool(_PLAIN.search(_CODE.sub(" ", message)))


def claims_success(reply):
    return bool(_CLAIM.search(reply))


_PET = re.compile(r"(?:,\s*)?\b(?:my\s+)?(?:darling|sweetheart|honey|gorgeous|sugar|babe|baby|mortal|handsome|beautiful one)\b(?=\s*[,.!?;:]|\s*$|\s+[😈💜🔥])", re.I)
_EMOJI = re.compile(r"\s*[😈💜🔥😘😏💋🖤]\ufe0f?")
_FLIRTY = re.compile(r"[^.!?\n]*\b(?:come closer|tempt(?:ing|ress|ed)?|seduc\w*|irresistible|wicked\w*|naughty|savor every|succubus|demoness|couldn['’]t resist|"
                     r"my lair|devour\w*|delicious|blush|velvet)\b[^.!?\n]*[.!?]*", re.I)


def plain_words(words):
    """Take pet names, flirty sentences and suggestive emoji out of a reply, leaving code untouched."""
    parts = re.split(r"(```.*?(?:```|$)|`[^`\n]*`)", words, flags=re.S)
    for i in range(0, len(parts), 2):
        s = _FLIRTY.sub("", _EMOJI.sub("", parts[i]))
        parts[i] = _PET.sub("", s)
    out = "".join(parts).strip()
    return out or ("Okay." if words.strip() else "")
