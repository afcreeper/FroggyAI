import os

class FileManager:
    """
    The 'Hands' of the agent. Handles physical file operations
    with built-in integrity checks.
    """
    def __init__(self, base_dir='.'):
        self.base_dir = base_dir

    def _get_full_path(self, relative_path):
        return os.path.abspath(os.path.join(self.base_dir, relative_path))

    def write_file(self, path, content):
        full_path = self._get_full_path(path)
        os.makedirs(os.path.dirname(full_path), exist_ok=True)
        
        try:
            with open(full_path, 'w') as f:
                f.write(content)
            
            # Integrity Check: Read it back to ensure it matches
            with open(full_path, 'r') as f:
                verify_content = f.read()
            
            if verify_content == content:
                return {"status": "success", "path": path}
            else:
                return {"status": "error", "message": "Integrity check failed: content mismatch"}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    def read_file(self, path):
        full_path = self._get_full_path(path)
        try:
            with open(full_path, 'r') as f:
                return {"status": "success", "content": f.read()}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    def list_files(self, directory='.'):
        full_path = self._get_full_path(directory)
        try:
            files = os.listdir(full_path)
            return {"status": "success", "files": files}
        except Exception as e:
            return {"status": "error", "message": str(e)}
