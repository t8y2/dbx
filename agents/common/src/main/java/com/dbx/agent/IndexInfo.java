package com.dbx.agent;

import java.util.Collections;
import java.util.List;
import java.util.Objects;

public final class IndexInfo {
    private String owner;
    private String name;
    private List<String> columns;
    private boolean is_unique;
    private boolean is_primary;
    private String filter;
    private String index_type;
    private List<String> included_columns;
    private String comment;
    // Parallel to `columns`: true at index i means columns[i] is a raw expression (e.g. sourced
    // from pg_get_indexdef), not a plain column name. Empty when the introspection source
    // doesn't track this (provenance unknown for that dialect/path). Mirrors
    // crate::types::IndexInfo::key_is_expression on the Rust side (#6312 review).
    private List<Boolean> key_is_expression;
    private List<String> key_directions = Collections.emptyList();
    private String visibility;
    private boolean key_metadata_complete;
    private List<Integer> key_options = Collections.emptyList();
    // True when this index is the object behind a table constraint (PRIMARY KEY / UNIQUE)
    // instead of a standalone index. Dameng lists both kinds in ALL_INDEXES but only accepts
    // index-level DDL for standalone ones, so the SQL builder needs to tell them apart
    // (#7959). Mirrors crate::types::IndexInfo::constraint_backed on the Rust side; false
    // when the introspection source doesn't report it.
    private boolean constraint_backed;
    private String primary_key_constraint_name;

    public IndexInfo() {
        this("", Collections.emptyList(), false, false);
    }

    public IndexInfo(String name, List<String> columns, boolean is_unique, boolean is_primary) {
        this(name, columns, is_unique, is_primary, null, null, null, null, Collections.emptyList());
    }

    public IndexInfo(
        String name,
        List<String> columns,
        boolean is_unique,
        boolean is_primary,
        String filter,
        String index_type,
        List<String> included_columns,
        String comment
    ) {
        this(name, columns, is_unique, is_primary, filter, index_type, included_columns, comment, Collections.emptyList());
    }

    public IndexInfo(
        String name,
        List<String> columns,
        boolean is_unique,
        boolean is_primary,
        String filter,
        String index_type,
        List<String> included_columns,
        String comment,
        List<Boolean> key_is_expression
    ) {
        this.name = name;
        this.columns = columns == null ? Collections.emptyList() : columns;
        this.is_unique = is_unique;
        this.is_primary = is_primary;
        this.filter = filter;
        this.index_type = index_type;
        this.included_columns = included_columns;
        this.comment = comment;
        this.key_is_expression = key_is_expression == null ? Collections.emptyList() : key_is_expression;
    }

    public String getName() {
        return name;
    }

    public String getOwner() { return owner; }

    public void setOwner(String owner) { this.owner = owner; }

    public List<String> getColumns() {
        return columns;
    }

    public boolean getIs_unique() {
        return is_unique;
    }

    public boolean getIs_primary() {
        return is_primary;
    }

    public String getFilter() {
        return filter;
    }

    public String getIndex_type() {
        return index_type;
    }

    public List<String> getIncluded_columns() {
        return included_columns;
    }

    public String getComment() {
        return comment;
    }

    public List<Boolean> getKey_is_expression() {
        return key_is_expression;
    }

    public List<String> getKey_directions() {
        return key_directions;
    }

    public String getVisibility() {
        return visibility;
    }

    public boolean getKey_metadata_complete() {
        return key_metadata_complete;
    }

    public List<Integer> getKey_options() {
        return key_options;
    }

    public boolean getConstraint_backed() {
        return constraint_backed;
    }

    public String getPrimary_key_constraint_name() {
        return primary_key_constraint_name;
    }

    public void setPrimary_key_constraint_name(String primary_key_constraint_name) {
        this.primary_key_constraint_name = primary_key_constraint_name;
    }

    public void setName(String name) {
        this.name = name;
    }

    public void setColumns(List<String> columns) {
        this.columns = columns;
    }

    public void setIs_unique(boolean is_unique) {
        this.is_unique = is_unique;
    }

    public void setIs_primary(boolean is_primary) {
        this.is_primary = is_primary;
    }

    public void setFilter(String filter) {
        this.filter = filter;
    }

    public void setIndex_type(String index_type) {
        this.index_type = index_type;
    }

    public void setIncluded_columns(List<String> included_columns) {
        this.included_columns = included_columns;
    }

    public void setComment(String comment) {
        this.comment = comment;
    }

    public void setKey_is_expression(List<Boolean> key_is_expression) {
        this.key_is_expression = key_is_expression;
    }

    public void setKey_directions(List<String> key_directions) {
        this.key_directions = key_directions == null ? Collections.emptyList() : key_directions;
    }

    public void setVisibility(String visibility) {
        this.visibility = visibility;
    }

    public void setKey_metadata_complete(boolean key_metadata_complete) {
        this.key_metadata_complete = key_metadata_complete;
    }

    public void setKey_options(List<Integer> key_options) {
        this.key_options = key_options == null ? Collections.emptyList() : key_options;
    }

    public void setConstraint_backed(boolean constraint_backed) {
        this.constraint_backed = constraint_backed;
    }

    @Override
    public boolean equals(Object other) {
        if (this == other) return true;
        if (!(other instanceof IndexInfo)) return false;
        IndexInfo that = (IndexInfo) other;
        return is_unique == that.is_unique
            && is_primary == that.is_primary
            && constraint_backed == that.constraint_backed
            && Objects.equals(name, that.name)
            && Objects.equals(owner, that.owner)
            && Objects.equals(columns, that.columns)
            && Objects.equals(filter, that.filter)
            && Objects.equals(index_type, that.index_type)
            && Objects.equals(included_columns, that.included_columns)
            && Objects.equals(comment, that.comment)
            && Objects.equals(key_is_expression, that.key_is_expression)
            && Objects.equals(key_directions, that.key_directions)
            && Objects.equals(visibility, that.visibility)
            && key_metadata_complete == that.key_metadata_complete
            && Objects.equals(key_options, that.key_options)
            && Objects.equals(primary_key_constraint_name, that.primary_key_constraint_name);
    }

    @Override
    public int hashCode() {
        return Objects.hash(
            owner,
            name,
            columns,
            is_unique,
            is_primary,
            filter,
            index_type,
            included_columns,
            comment,
            key_is_expression,
            key_directions,
            visibility,
            key_metadata_complete,
            key_options,
            constraint_backed,
            primary_key_constraint_name
        );
    }

    @Override
    public String toString() {
        return "IndexInfo(name=" + name
            + ", columns=" + columns
            + ", is_unique=" + is_unique
            + ", is_primary=" + is_primary
            + ", filter=" + filter
            + ", index_type=" + index_type
            + ", included_columns=" + included_columns
            + ", comment=" + comment
            + ", key_is_expression=" + key_is_expression
            + ", key_directions=" + key_directions
            + ", visibility=" + visibility
            + ", key_metadata_complete=" + key_metadata_complete
            + ", key_options=" + key_options
            + ", constraint_backed=" + constraint_backed
            + ", primary_key_constraint_name=" + primary_key_constraint_name
            + ")";
    }
}
