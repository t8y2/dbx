package com.dbx.agent;

import java.util.Objects;

public final class ObjectInfo {
    private String name;
    private String object_type;
    private String schema;
    private String comment;
    private Boolean valid;
    private String signature;
    private String parent_name;
    private String parent_schema;
    private TriggerInfo trigger;

    public ObjectInfo() {
        this("", "", null, null, null);
    }

    public ObjectInfo(String name, String object_type) {
        this(name, object_type, null, null);
    }

    public ObjectInfo(String name, String object_type, String schema, String comment) {
        this(name, object_type, schema, comment, null);
    }

    public ObjectInfo(String name, String object_type, String schema, String comment, Boolean valid) {
        this.name = name;
        this.object_type = object_type;
        this.schema = schema;
        this.comment = comment;
        this.valid = valid;
    }

    public String getName() {
        return name;
    }

    public String getObject_type() {
        return object_type;
    }

    public String getSchema() {
        return schema;
    }

    public String getComment() {
        return comment;
    }

    public Boolean getValid() {
        return valid;
    }

    public String getSignature() {
        return signature;
    }

    public void setName(String name) {
        this.name = name;
    }

    public void setObject_type(String object_type) {
        this.object_type = object_type;
    }

    public void setSchema(String schema) {
        this.schema = schema;
    }

    public void setComment(String comment) {
        this.comment = comment;
    }

    public void setValid(Boolean valid) {
        this.valid = valid;
    }

    public void setSignature(String signature) {
        this.signature = signature;
    }

    public String getParent_schema() {
        return parent_schema;
    }

    public void setParent_schema(String parentSchema) {
        this.parent_schema = parentSchema;
    }

    public TriggerInfo getTrigger() {
        return trigger;
    }

    public void setTrigger(TriggerInfo trigger) {
        this.trigger = trigger;
    }

    public String getParent_name() {
        return parent_name;
    }

    public void setParent_name(String parentName) {
        this.parent_name = parentName;
    }

    @Override
    public boolean equals(Object other) {
        if (this == other) return true;
        if (!(other instanceof ObjectInfo)) return false;
        ObjectInfo that = (ObjectInfo) other;
        return Objects.equals(name, that.name)
            && Objects.equals(object_type, that.object_type)
            && Objects.equals(schema, that.schema)
            && Objects.equals(comment, that.comment)
            && Objects.equals(parent_name, that.parent_name)
            && Objects.equals(valid, that.valid)
            && Objects.equals(signature, that.signature)
            && Objects.equals(parent_schema, that.parent_schema)
            && Objects.equals(trigger, that.trigger);
    }

    @Override
    public int hashCode() {
        return Objects.hash(name, object_type, schema, comment, valid, signature, parent_name, parent_schema, trigger);
    }

    @Override
    public String toString() {
        return "ObjectInfo(name=" + name
            + ", object_type=" + object_type
            + ", schema=" + schema
            + ", comment=" + comment
            + ", valid=" + valid
            + (signature == null ? "" : ", signature=" + signature)
            + ")";
    }
}
