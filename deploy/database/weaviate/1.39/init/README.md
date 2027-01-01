# Weaviate sample

After the readiness check, the recipe creates the `DbxSample` collection and one object with a three-dimensional vector and the note `DBX smoke`. No external embedding service is needed.

The bootstrap checks the fixed object ID before inserting. Repeated verification reuses the sample. Keep that object unchanged when adding your own data to the named volume.
