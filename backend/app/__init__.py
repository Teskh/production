__all__ = ["main"]

# SELOCAL's antivirus (Kaspersky) re-signs outgoing HTTPS with its own CA,
# which Windows trusts but Python's bundled certifi list does not. Verify
# certificates against the operating system's store instead, so calls to
# Microsoft, GeoVictoria and BUK work behind it. Optional outside production.
try:
    import truststore
except ImportError:
    pass
else:
    truststore.inject_into_ssl()
