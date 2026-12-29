from core.intent_parser import IntentParser
from brain.self_correction import SelfCorrectionEngine
from tools.file_manager import FileManager

class Orchestrator:
    """
    The 'Brain'. Coordinates the parser, corrector, and tools.
    """
    def __init__(self):
        self.parser = IntentParser()
        self.corrector = SelfCorrectionEngine()
        self.file_manager = FileManager()

    def execute(self, user_input):
        print(f"\n[Orchestrator] Processing: {user_input}")
        
        # 1. Parse Intent
        intent = self.parser.parse(user_input)
        print(f"[Orchestrator] Intent Detected: {intent['intent']}")

        # 2. Validate via Self-Correction
        validation = self.corrector.validate(intent)
        if not validation['valid']:
            print(f"[Orchestrator] Blocked by Self-Correction: {validation['reason']}")
            return validation['reason']

        # 3. Execute Tool
        if intent['intent'] == 'write_file':
            result = self.file_manager.write_file(intent['args']['path'], intent['args']['content'])
        elif intent['intent'] == 'read_file':
            result = self.file_manager.read_file(intent['args']['path'])
        elif intent['intent'] == 'list_files':
            result = self.file_manager.list_files(intent['args'].get('path', '.'))
        else:
            result = {"status": "error", "message": "Unknown intent"}

        # 4. Final Integrity Check on Result
        if result['status'] == 'success':
            print(f"[Orchestrator] Execution Successful: {result}")
        else:
            print(f"[Orchestrator] Execution Failed: {result['message']}")
            
        return result
