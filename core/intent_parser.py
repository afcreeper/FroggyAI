# Intent Parser

class IntentParser:
    def __init__():
        self.keywords = {
            'read': ['read', 'fetch', 'get'],
            'write': ['write', 'create', 'add', 'save'],
            'analyze': ['analyze', 'check', 'debug']
        }

    def parse(self, text: str):
        """Simple keyword-based intent detection."""
        text = text.lower()
        for intent, keys in self.keywords.items():
            if any(k in text for k in keys):
                return intent
        return 'unknown'
